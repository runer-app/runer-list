package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/labstack/echo/v5"
	"github.com/stretchr/testify/require"
)

func TestJoinPageHandsTheFragmentToTheApp(t *testing.T) {
	e := echo.New()
	e.GET("/join", joinHandler)
	rec := httptest.NewRecorder()
	e.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/join", nil))

	require.Equal(t, http.StatusOK, rec.Code)
	require.True(t, strings.HasPrefix(rec.Header().Get("Content-Type"), "text/html"))
	require.Contains(t, rec.Body.String(), "runer://join?host=")
	// Only the page's own inline script and style run, by hash.
	csp := rec.Header().Get("Content-Security-Policy")
	require.Equal(t, joinCSP, csp)
	require.Contains(t, csp, "script-src '"+cspHash(joinScript)+"'")
	require.NotContains(t, csp, "unsafe-inline")
}

func TestAppSiteAssociationNamesTheAppForJoin(t *testing.T) {
	e := echo.New()
	e.GET("/.well-known/apple-app-site-association", appSiteAssociation("GA2VD8932H.app.runer.list"))
	rec := httptest.NewRecorder()
	e.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/.well-known/apple-app-site-association", nil))

	require.Equal(t, http.StatusOK, rec.Code)
	require.True(t, strings.HasPrefix(rec.Header().Get("Content-Type"), "application/json"))
	require.JSONEq(t, `{"applinks":{"details":[{"appIDs":["GA2VD8932H.app.runer.list"],"components":[{"/":"/join"}]}]}}`, rec.Body.String())
}
