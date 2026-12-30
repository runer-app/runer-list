package auth

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestAppUserAgent(t *testing.T) {
	for _, s := range []string{
		"Runer/0.5.5 (windows)", "Runer/1.12.0 (linux)", "Runer/0.5.5 (macos)", "Runer/0.5.5 (ios)", "Runer/0.5.5 (android)",
	} {
		got := appUserAgent(s)
		require.NotNil(t, got, s)
		require.Equal(t, s, *got)
	}
	for _, s := range []string{
		"", "Go-http-client/1.1", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "runer/0.5.5 (windows)",
		"Runer/0.5 (windows)", "Runer/0.5.5-beta (windows)", "Runer/0.5.5 (freebsd)", "Runer/0.5.5 (windows 11)",
		"Runer/0.5.5 (windows) x", " Runer/0.5.5 (windows)", "Runer/0.5.5 (windows)\n", "Runer/123456.0.0 (windows)",
	} {
		require.Nil(t, appUserAgent(s), "%q", s)
	}
}
