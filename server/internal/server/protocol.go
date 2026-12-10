package server

import (
	"net/http"
	"runtime/debug"
	"strconv"

	"github.com/labstack/echo/v5"
)

// The protocol levels (API reference: Protocol level), as protocol/version.json
// has them. They move only when the HTTP or WebSocket API breaks.
const (
	// ProtocolLevel is the level this server speaks, sent on every response.
	ProtocolLevel = 2
	// MinProtocolLevel is the lowest level a client may send on /v1. A
	// request without the header is level 0: an app from before levels.
	MinProtocolLevel = 2
)

// ProtocolHeader carries the level both ways.
const ProtocolHeader = "Runer-Protocol"

// VersionHeader carries the server's own version. Informational only: no client
// decides anything on it (the protocol level is the compatibility signal).
const VersionHeader = "Runer-Version"

// Version is set at build time (-ldflags "-X .../internal/server.Version=1.2.3").
// Without it the server says "dev", plus the commit when the build has one.
var Version = ""

func version() string {
	if Version != "" {
		return Version
	}
	if bi, ok := debug.ReadBuildInfo(); ok {
		for _, s := range bi.Settings {
			if s.Key == "vcs.revision" && len(s.Value) >= 7 {
				return "dev-" + s.Value[:7]
			}
		}
	}
	return "dev"
}

// ErrClientTooOld is a /v1 request below the minimum level.
var ErrClientTooOld = echo.NewHTTPError(http.StatusUpgradeRequired, "this app is too old for the server; update it")

// advertiseProtocol sends ProtocolLevel and the version on every response, /healthz included.
func advertiseProtocol(next echo.HandlerFunc) echo.HandlerFunc {
	return func(c *echo.Context) error {
		c.Response().Header().Set(ProtocolHeader, strconv.Itoa(ProtocolLevel))
		c.Response().Header().Set(VersionHeader, version())
		return next(c)
	}
}

// requireProtocol refuses a request whose level is below min. A missing or
// unreadable header counts as 0.
func requireProtocol(min int) echo.MiddlewareFunc {
	return func(next echo.HandlerFunc) echo.HandlerFunc {
		return func(c *echo.Context) error {
			level, _ := strconv.Atoi(c.Request().Header.Get(ProtocolHeader))
			if level < min {
				return ErrClientTooOld
			}
			return next(c)
		}
	}
}
