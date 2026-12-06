package config

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func setRequired(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://x")
	t.Setenv("ORIGIN", "tauri://localhost")
	t.Setenv("PUBLIC_URL", "https://api.example.com")
}

func TestLimitsDefaultToZeroWhenUnset(t *testing.T) {
	setRequired(t)
	cfg, err := Load()
	require.NoError(t, err)
	require.Zero(t, cfg.SignupsPerIPPerHour)
	require.Zero(t, cfg.SignupPoWBits)
}

func TestLimitsParseAndBound(t *testing.T) {
	setRequired(t)
	t.Setenv("SIGNUPS_PER_IP_PER_HOUR", "500")
	t.Setenv("SIGNUP_POW_BITS", "22")
	t.Setenv("LISTS_PER_ACCOUNT", "250")
	t.Setenv("PEOPLE_PER_LIST", "10")
	t.Setenv("SYNC_WRITES_PER_ACCOUNT_PER_MINUTE", "600")
	cfg, err := Load()
	require.NoError(t, err)
	require.Equal(t, 500, cfg.SignupsPerIPPerHour)
	require.Equal(t, 22, cfg.SignupPoWBits)
	require.Equal(t, 250, cfg.ListsPerAccount)
	require.Equal(t, 10, cfg.PeoplePerList)
	require.Equal(t, 600, cfg.SyncWritesPerAccountPerMinute)

	for _, bad := range []struct{ name, value string }{
		{"SIGNUP_POW_BITS", "4"},  // trivial work
		{"SIGNUP_POW_BITS", "40"}, // minutes on a phone
		{"SIGNUPS_PER_IP_PER_HOUR", "0"},
		{"CHALLENGES_PER_IP_PER_MINUTE", "lots"},
		{"PEOPLE_PER_LIST", "0"},
		{"LISTS_PER_ACCOUNT", "-1"},
		{"SYNC_WRITES_PER_ACCOUNT_PER_MINUTE", "0"},
	} {
		t.Run(bad.name+"="+bad.value, func(t *testing.T) {
			setRequired(t)
			t.Setenv(bad.name, bad.value)
			_, err := Load()
			require.ErrorContains(t, err, bad.name)
		})
	}
}

func TestAppleAppID(t *testing.T) {
	setRequired(t)
	cfg, err := Load()
	require.NoError(t, err)
	require.Empty(t, cfg.AppleAppID)

	t.Setenv("APPLE_APP_ID", "GA2VD8932H.app.runer.list")
	cfg, err = Load()
	require.NoError(t, err)
	require.Equal(t, "GA2VD8932H.app.runer.list", cfg.AppleAppID)

	for _, bad := range []string{"GA2VD8932H", "app.runer.list", "GA2VD8932H.app", "ga2vd8932h.app.runer.list", "GA2VD8932H.app.runer.list\n"} {
		t.Setenv("APPLE_APP_ID", bad)
		_, err = Load()
		require.Error(t, err, bad)
	}
}
