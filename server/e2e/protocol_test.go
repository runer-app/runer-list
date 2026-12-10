package e2e_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	"runer-api/internal/auth"
	"runer-api/internal/server"

	"github.com/stretchr/testify/require"
)

// Every response names the server's protocol level, /healthz included.
func TestProtocolLevelAdvertised(t *testing.T) {
	baseURL, _ := newTestServer(t, auth.DefaultChallengeTTL)
	for _, path := range []string{"/healthz", "/v1/account"} {
		resp, err := http.Get(baseURL + path)
		require.NoError(t, err)
		_ = resp.Body.Close()
		require.Equal(t, strconv.Itoa(server.ProtocolLevel), resp.Header.Get(server.ProtocolHeader), path)
	}
}

// Every response names the server's version, /healthz included. A test build
// is not stamped, so it says dev.
func TestVersionAdvertised(t *testing.T) {
	baseURL, _ := newTestServer(t, auth.DefaultChallengeTTL)
	for _, path := range []string{"/healthz", "/v1/account"} {
		resp, err := http.Get(baseURL + path)
		require.NoError(t, err)
		_ = resp.Body.Close()
		require.Contains(t, resp.Header.Get(server.VersionHeader), "dev", path)
	}
}

// Below the minimum, /v1 refuses with 426 client_too_old, the WebSocket
// upgrade too; a request without the header is level 0. /healthz still answers.
func TestProtocolLevelBelowMinimumRefused(t *testing.T) {
	_, pool := newTestServer(t, auth.DefaultChallengeTTL)
	e := newServer(t, pool, server.Options{Origin: testOrigin, PublicURL: "http://unused", MinProtocolLevel: 2})

	do := func(method, path, level string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, nil)
		req.Header.Set("Origin", testOrigin)
		if level != "" {
			req.Header.Set(server.ProtocolHeader, level)
		}
		rec := httptest.NewRecorder()
		e.ServeHTTP(rec, req)
		return rec
	}
	code := func(rec *httptest.ResponseRecorder) string {
		var body struct{ Error struct{ Code string } }
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
		return body.Error.Code
	}

	for _, level := range []string{"", "1", "junk"} {
		rec := do(http.MethodGet, "/v1/account", level)
		require.Equal(t, http.StatusUpgradeRequired, rec.Code, level)
		require.Equal(t, "client_too_old", code(rec))
	}
	rec := do(http.MethodGet, "/v1/sync", "1")
	require.Equal(t, http.StatusUpgradeRequired, rec.Code)
	require.Equal(t, "client_too_old", code(rec))

	// At the minimum, the request reaches the route: here, no session.
	require.Equal(t, http.StatusUnauthorized, do(http.MethodGet, "/v1/account", "2").Code)
	require.Equal(t, http.StatusOK, do(http.MethodGet, "/healthz", "").Code)
}
