package server

import (
	"net/http"
	"strconv"

	"github.com/labstack/echo/v5"
)

// The protocol levels (API reference: Protocol level), as protocol/version.json
// has them. They move only when the HTTP or WebSocket API breaks.
const (
	// ProtocolLevel is the level this server speaks, sent on every response.
	ProtocolLevel = 1
	// MinProtocolLevel is the lowest level a client may send on /v1. A
	// request without the header is level 0: an app from before levels.
	MinProtocolLevel = 0
)

// ProtocolHeader carries the level both ways.
const ProtocolHeader = "Runer-Protocol"

// ErrClientTooOld is a /v1 request below the minimum level.
var ErrClientTooOld = echo.NewHTTPError(http.StatusUpgradeRequired, "this app is too old for the server; update it")

// advertiseProtocol sends ProtocolLevel on every response, /healthz included.
func advertiseProtocol(next echo.HandlerFunc) echo.HandlerFunc {
	return func(c *echo.Context) error {
		c.Response().Header().Set(ProtocolHeader, strconv.Itoa(ProtocolLevel))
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
