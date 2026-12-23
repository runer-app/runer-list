// Command server runs the runer list server: one binary, one
// container (docs/self-hosting.md).
package main

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"runer-api/internal/auth"
	"runer-api/internal/config"
	"runer-api/internal/limits"
	"runer-api/internal/retention"
	"runer-api/internal/server"
	"runer-api/internal/store"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/labstack/echo/v5"
)

func main() {
	if err := run(); err != nil {
		slog.Error("server exited", "error", err)
		os.Exit(1)
	}
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	cfg, err := config.Load()
	if err != nil {
		return err
	}

	pool, err := store.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()

	lim := auth.DefaultLimits
	setIf(&lim.ChallengesPerIPPerMinute, cfg.ChallengesPerIPPerMinute)
	setIf(&lim.SignupsPerIPPerHour, cfg.SignupsPerIPPerHour)
	setIf(&lim.SignupBurstPerIP, cfg.SignupBurstPerIP)
	setIf(&lim.SignupPoWBits, cfg.SignupPoWBits)
	plan := limits.DefaultPlan
	setIf(&plan.ListsPerAccount, cfg.ListsPerAccount)
	setIf(&plan.PeoplePerList, cfg.PeoplePerList)
	syncWrites := server.DefaultSyncWritesPerAccountPerMinute
	setIf(&syncWrites, cfg.SyncWritesPerAccountPerMinute)
	slog.Info("limits", "challenges_per_ip_per_minute", lim.ChallengesPerIPPerMinute,
		"signups_per_ip_per_hour", lim.SignupsPerIPPerHour, "signup_burst_per_ip", lim.SignupBurstPerIP,
		"signup_pow_bits", lim.SignupPoWBits, "lists_per_account", plan.ListsPerAccount,
		"people_per_list", plan.PeoplePerList, "sync_writes_per_account_per_minute", syncWrites)

	e, err := server.New(ctx, pool, server.Options{
		Origin: cfg.Origin, PublicURL: cfg.PublicURL, TrustedProxies: cfg.TrustedProxies,
		Limits: lim, InviteReadsPerIPPerMinute: cfg.InviteReadsPerIPPerMinute,
		Plan: plan, SyncWritesPerAccountPerMinute: syncWrites,
		DeviceNoticeGrace: time.Duration(cfg.NewDeviceNoticeGraceDays) * 24 * time.Hour,
		AppleAppID:        cfg.AppleAppID,
	})
	if err != nil {
		return err
	}
	go daily(ctx, purge(pool))

	// Blocks until ctx is cancelled, then shuts down gracefully (10s).
	return echo.StartConfig{
		Address:         cfg.ListenAddr,
		HideBanner:      true,
		GracefulTimeout: 10 * time.Second,
		BeforeServeFunc: func(s *http.Server) error {
			// No Read/WriteTimeout: they would also cut long-lived WebSockets.
			// Header and idle timeouts stop slow-header and idle-connection hoarding.
			s.ReadHeaderTimeout = 10 * time.Second
			s.IdleTimeout = 120 * time.Second
			return nil
		},
	}.Start(ctx, e)
}

// setIf overrides a default with a configured value; 0 means unset.
func setIf(dst *int, v int) {
	if v != 0 {
		*dst = v
	}
}

// daily runs job once at startup and then every 24 hours until ctx is done.
func daily(ctx context.Context, job func(context.Context)) {
	job(ctx)
	ticker := time.NewTicker(24 * time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			job(ctx)
		}
	}
}

// purge is the retention job.
func purge(pool *pgxpool.Pool) func(context.Context) {
	purger := retention.NewPurger(pool, retention.RealClock{})
	return func(ctx context.Context) {
		report, err := purger.PurgeOnce(ctx)
		if err != nil {
			slog.Error("retention purge failed", "error", err)
			return
		}
		slog.Info("retention purge complete", "sessions", report.Sessions, "invite_packages", report.InvitePackages)
	}
}
