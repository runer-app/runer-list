// Package server wires the Go application: middleware, routes, error
// handling. cmd/server/main.go only calls New and starts it.
package server

import (
	"context"
	"log/slog"
	"net"
	"net/http"
	"time"

	"runer-api/internal/account"
	"runer-api/internal/auth"
	"runer-api/internal/grouplog"
	"runer-api/internal/invite"
	"runer-api/internal/limits"
	"runer-api/internal/store"
	syncpkg "runer-api/internal/sync"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/labstack/echo/v5"
	"github.com/labstack/echo/v5/middleware"
)

// Options configures New. Origin, PublicURL and TrustedProxies come from
// config.Config in production.
type Options struct {
	// Origin is the only Origin header accepted on mutations and the
	// WebSocket upgrade.
	Origin string
	// PublicURL is the canonical API URL login and rekey signatures cover.
	PublicURL string
	// TrustedProxies are the peers whose X-Forwarded-For is honoured.
	TrustedProxies []*net.IPNet
	// ChallengeTTL is the login-challenge lifetime; zero means
	// auth.DefaultChallengeTTL. Only tests change it.
	ChallengeTTL time.Duration
	// Limits are the per-IP budgets and signup difficulty; the zero value
	// means auth.DefaultLimits.
	Limits auth.Limits
	// InviteReadsPerIPPerMinute caps unauthenticated invite package reads;
	// zero means DefaultInviteReadsPerIPPerMinute.
	InviteReadsPerIPPerMinute int
	// Plan is what each account may hold; a zero field means
	// limits.DefaultPlan's.
	Plan limits.Plan
	// SyncWritesPerAccountPerMinute is the sync write budget each account's
	// connections share on one instance; zero means
	// DefaultSyncWritesPerAccountPerMinute.
	SyncWritesPerAccountPerMinute int
	// DeviceNoticeGrace is how long after devices came in (migration 0008)
	// a new device makes no notice; zero means none. Production passes
	// config's NEW_DEVICE_NOTICE_GRACE_DAYS.
	DeviceNoticeGrace time.Duration
	// AppleAppID is the iOS app (`<Team ID>.<bundle id>`) that may open
	// /join links as universal links; empty serves no
	// apple-app-site-association file.
	AppleAppID string
	// MinProtocolLevel is the lowest protocol level /v1 accepts; zero means
	// the MinProtocolLevel constant. Only tests change it.
	MinProtocolLevel int
}

// DefaultInviteReadsPerIPPerMinute is the default invite package read
// budget per IP.
const DefaultInviteReadsPerIPPerMinute = 30

// DefaultSyncWritesPerAccountPerMinute is the default sync write budget per
// account.
const DefaultSyncWritesPerAccountPerMinute = 300

// New builds a fully wired Echo instance. Middleware order: RequestID,
// the protocol level header, Logger, Recover, body limit, security headers,
// then routes (Origin and the client's protocol level are checked on the /v1
// group).
// The sync relay listens for notifications from every instance until ctx
// is done; New returns once it does, or the error if it can't.
func New(ctx context.Context, pool *pgxpool.Pool, opts Options) (*echo.Echo, error) {
	if opts.ChallengeTTL == 0 {
		opts.ChallengeTTL = auth.DefaultChallengeTTL
	}
	if opts.Limits == (auth.Limits{}) {
		opts.Limits = auth.DefaultLimits
	}
	if opts.InviteReadsPerIPPerMinute == 0 {
		opts.InviteReadsPerIPPerMinute = DefaultInviteReadsPerIPPerMinute
	}
	if opts.Plan.ListsPerAccount == 0 {
		opts.Plan.ListsPerAccount = limits.DefaultPlan.ListsPerAccount
	}
	if opts.Plan.PeoplePerList == 0 {
		opts.Plan.PeoplePerList = limits.DefaultPlan.PeoplePerList
	}
	if opts.SyncWritesPerAccountPerMinute == 0 {
		opts.SyncWritesPerAccountPerMinute = DefaultSyncWritesPerAccountPerMinute
	}
	if opts.MinProtocolLevel == 0 {
		opts.MinProtocolLevel = MinProtocolLevel
	}
	origin := opts.Origin

	e := echo.New()
	e.HTTPErrorHandler = httpErrorHandler
	// Per-IP limits key on c.RealIP(). X-Forwarded-For is honoured only
	// when the direct peer is a configured trusted proxy (TRUSTED_PROXIES);
	// any other peer is keyed on its own address and can't spoof one.
	trust := []echo.TrustOption{echo.TrustLoopback(false), echo.TrustLinkLocal(false), echo.TrustPrivateNet(false)}
	for _, n := range opts.TrustedProxies {
		trust = append(trust, echo.TrustIPRange(n))
	}
	e.IPExtractor = echo.ExtractIPFromXFFHeader(trust...)

	e.Use(middleware.RequestID())
	e.Use(advertiseProtocol)
	e.Use(middleware.RequestLoggerWithConfig(middleware.RequestLoggerConfig{
		// The route pattern, never the raw URI: paths carry credentials
		// (GET /invites/{invite_id} — the id IS the invite credential).
		LogStatus: true, LogRoutePath: true, LogMethod: true, LogLatency: true,
		// Run httpErrorHandler here so the logged status is the one sent,
		// not 500 for every domain error.
		HandleError: true,
		LogValuesFunc: func(c *echo.Context, v middleware.RequestLoggerValues) error {
			level := slog.LevelInfo
			if v.Error != nil {
				level = slog.LevelError
			}
			slog.Log(c.Request().Context(), level, "request",
				"method", v.Method, "route", v.RoutePath, "status", v.Status, "latency", v.Latency, "error", withoutAddrs(v.Error))
			return nil
		},
	}))
	e.Use(middleware.Recover())
	// Largest legitimate body is a log entry carrying one envelope per
	// member; 1 MiB leaves ample room. WebSocket frames have their own limits.
	e.Use(middleware.BodyLimit(1 << 20))
	// A JSON API: nothing may render, frame or embed it. HSTS is sent only
	// over TLS (or X-Forwarded-Proto: https from the proxy).
	e.Use(middleware.SecureWithConfig(middleware.SecureConfig{
		ContentTypeNosniff:    "nosniff",
		XFrameOptions:         "DENY",
		HSTSMaxAge:            31536000,
		ContentSecurityPolicy: "default-src 'none'; frame-ancestors 'none'",
		ReferrerPolicy:        "no-referrer",
	}))

	accounts := store.NewAccounts(pool)
	sessions := store.NewSessions(pool)
	groups := store.NewGroups(pool)
	invites := store.NewInvites(pool)
	updates := store.NewUpdates(pool)
	snapshots := store.NewSnapshots(pool)
	challenges := store.NewChallenges(pool)

	e.GET("/healthz", func(c *echo.Context) error {
		if err := pool.Ping(c.Request().Context()); err != nil {
			return echo.NewHTTPError(http.StatusServiceUnavailable, "database unavailable")
		}
		return c.String(http.StatusOK, "ok")
	})

	e.GET("/join", joinHandler)
	if opts.AppleAppID != "" {
		e.GET("/.well-known/apple-app-site-association", appSiteAssociation(opts.AppleAppID))
	}

	v1 := e.Group("/v1")
	v1.Use(auth.RequireOrigin(origin))
	v1.Use(requireProtocol(opts.MinProtocolLevel))

	requireSession := auth.RequireSession(sessions, accounts)

	// syncHandler is built first so it can be passed in as the Notifier
	// that closes a removed member's live connections, and as the
	// ConnCloser that ends sockets when their session ends.
	syncHandler := syncpkg.NewHandler(pool, groups, accounts, sessions, updates, snapshots, origin, opts.SyncWritesPerAccountPerMinute)
	if err := syncHandler.Start(ctx); err != nil {
		return nil, err
	}
	syncHandler.RegisterRoutes(v1, requireSession)

	authHandler := auth.NewHandler(accounts, sessions, challenges, opts.PublicURL, opts.ChallengeTTL, opts.Limits, syncHandler, grouplog.ParseGenesis, opts.DeviceNoticeGrace)
	authHandler.RegisterRoutes(v1, requireSession)

	accountHandler := account.NewHandler(accounts, sessions, challenges, opts.PublicURL, syncHandler)
	accountHandler.RegisterRoutes(v1, requireSession)

	grouplogService := grouplog.NewService(groups, accounts, syncHandler, opts.Plan)
	grouplogHandler := grouplog.NewHandler(grouplogService, groups)
	grouplogHandler.RegisterRoutes(v1, requireSession)

	inviteService := invite.NewService(invites, groups, grouplogService, opts.Plan.PeoplePerList)
	inviteHandler := invite.NewHandler(inviteService, opts.InviteReadsPerIPPerMinute)
	inviteHandler.RegisterRoutes(v1, requireSession)

	return e, nil
}
