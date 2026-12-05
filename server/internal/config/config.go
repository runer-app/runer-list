// Package config loads server configuration from environment variables.
// Config is never hardcoded.
package config

import (
	"fmt"
	"net"
	"os"
	"regexp"
	"strconv"
	"strings"
)

type Config struct {
	// ListenAddr is the address the HTTP server binds, e.g. ":8080".
	ListenAddr string
	// DatabaseURL is the PostgreSQL connection string.
	DatabaseURL string
	// Origin is the single Origin header this server accepts on mutating
	// requests and the WebSocket upgrade (E2EE §3.4).
	Origin string
	// PublicURL is this server's canonical API base URL, e.g.
	// "https://api.runer.app". Login and rekey signatures cover it, so a
	// signature made for one server can't be relayed to another.
	PublicURL string
	// TrustedProxies are the peer ranges whose X-Forwarded-For is honoured
	// when deriving the client IP for per-IP limits. Empty by default: no
	// peer is trusted, so a client reaching the port directly can't spoof
	// its IP. Behind a reverse proxy, set it to exactly the proxy's
	// address or network, or every client shares the proxy's IP bucket.
	TrustedProxies []*net.IPNet

	// Per-IP budgets and signup difficulty (Self-hosting: Limits). Zero
	// means the server's default.
	ChallengesPerIPPerMinute  int
	SignupsPerIPPerHour       int
	SignupBurstPerIP          int
	SignupPoWBits             int
	InviteReadsPerIPPerMinute int

	// What each account may hold, and its sync write budget
	// (Self-hosting: Configuration). Zero means the server's default.
	ListsPerAccount               int
	PeoplePerList                 int
	SyncWritesPerAccountPerMinute int
	// NewDeviceNoticeGraceDays: devices first seen within this many days
	// of the server update that brought device ids make no new-device
	// notice, since every existing device gets its first id then.
	NewDeviceNoticeGraceDays int
	// AppleAppID, `<Team ID>.<bundle id>`, is the iOS app that may open
	// this server's invite links as universal links. Empty: no
	// apple-app-site-association file is served.
	AppleAppID string
}

// DefaultNewDeviceNoticeGraceDays is NEW_DEVICE_NOTICE_GRACE_DAYS unset.
const DefaultNewDeviceNoticeGraceDays = 14

// PoW difficulty bounds: below 8 bits the work is trivial, above 28 a
// phone takes minutes.
const (
	MinSignupPoWBits = 8
	MaxSignupPoWBits = 28
)

// Load reads configuration from the environment. Required: DATABASE_URL,
// ORIGIN, PUBLIC_URL. Optional: LISTEN_ADDR (default ":8080"),
// TRUSTED_PROXIES (comma-separated CIDRs, default none),
// NEW_DEVICE_NOTICE_GRACE_DAYS (default 14), APPLE_APP_ID (default none) and
// the limits below (docs/self-hosting.md).
func Load() (Config, error) {
	cfg := Config{
		ListenAddr:  envOr("LISTEN_ADDR", ":8080"),
		DatabaseURL: os.Getenv("DATABASE_URL"),
		Origin:      os.Getenv("ORIGIN"),
		PublicURL:   strings.TrimRight(os.Getenv("PUBLIC_URL"), "/"),
		AppleAppID:  os.Getenv("APPLE_APP_ID"),
	}
	if cfg.DatabaseURL == "" {
		return Config{}, fmt.Errorf("DATABASE_URL is required")
	}
	if cfg.Origin == "" {
		return Config{}, fmt.Errorf("ORIGIN is required")
	}
	if cfg.PublicURL == "" {
		return Config{}, fmt.Errorf("PUBLIC_URL is required")
	}
	if cfg.AppleAppID != "" && !appleAppID.MatchString(cfg.AppleAppID) {
		return Config{}, fmt.Errorf("APPLE_APP_ID must be <Team ID>.<bundle id>, e.g. ABCDE12345.com.example.app")
	}
	proxies, err := ParseCIDRs(os.Getenv("TRUSTED_PROXIES"))
	if err != nil {
		return Config{}, fmt.Errorf("TRUSTED_PROXIES: %w", err)
	}
	cfg.TrustedProxies = proxies

	for _, v := range []struct {
		name string
		dst  *int
		min  int
		max  int
	}{
		{"CHALLENGES_PER_IP_PER_MINUTE", &cfg.ChallengesPerIPPerMinute, 1, 1_000_000},
		{"SIGNUPS_PER_IP_PER_HOUR", &cfg.SignupsPerIPPerHour, 1, 1_000_000},
		{"SIGNUP_BURST_PER_IP", &cfg.SignupBurstPerIP, 1, 1_000_000},
		{"SIGNUP_POW_BITS", &cfg.SignupPoWBits, MinSignupPoWBits, MaxSignupPoWBits},
		{"INVITE_READS_PER_IP_PER_MINUTE", &cfg.InviteReadsPerIPPerMinute, 1, 1_000_000},
		{"LISTS_PER_ACCOUNT", &cfg.ListsPerAccount, 1, 1_000_000},
		{"PEOPLE_PER_LIST", &cfg.PeoplePerList, 1, 1_000_000},
		{"SYNC_WRITES_PER_ACCOUNT_PER_MINUTE", &cfg.SyncWritesPerAccountPerMinute, 1, 1_000_000},
	} {
		if *v.dst, err = intEnv(v.name, v.min, v.max); err != nil {
			return Config{}, err
		}
	}
	cfg.NewDeviceNoticeGraceDays = DefaultNewDeviceNoticeGraceDays
	if os.Getenv("NEW_DEVICE_NOTICE_GRACE_DAYS") != "" {
		if cfg.NewDeviceNoticeGraceDays, err = intEnv("NEW_DEVICE_NOTICE_GRACE_DAYS", 0, 365); err != nil {
			return Config{}, err
		}
	}
	return cfg, nil
}

// appleAppID is `<Team ID>.<bundle id>`: a 10-character Team ID, then a
// reverse-DNS bundle id.
var appleAppID = regexp.MustCompile(`^[A-Z0-9]{10}\.[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$`)

// intEnv reads an optional integer in [min, max]; unset is 0 (the default).
func intEnv(name string, min, max int) (int, error) {
	s := os.Getenv(name)
	if s == "" {
		return 0, nil
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < min || n > max {
		return 0, fmt.Errorf("%s must be an integer from %d to %d", name, min, max)
	}
	return n, nil
}

// ParseCIDRs parses a comma-separated CIDR list.
func ParseCIDRs(s string) ([]*net.IPNet, error) {
	var out []*net.IPNet
	for part := range strings.SplitSeq(s, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		_, n, err := net.ParseCIDR(part)
		if err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, nil
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
