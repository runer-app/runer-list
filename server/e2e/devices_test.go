package e2e_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"runer-api/internal/auth"
	"runer-api/internal/server"
	"runer-api/internal/testclient"

	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"
)

// newDevices is when the account's other devices first signed in, as far
// as c hasn't been told yet.
func newDevices(t *testing.T, c *testclient.Client) []string {
	t.Helper()
	acc, err := c.GetAccount(context.Background())
	require.NoError(t, err)
	var out []string
	for _, d := range acc.NewDevices {
		out = append(out, d.FirstSeen)
	}
	return out
}

func deviceRows(t *testing.T, accountID string) int {
	t.Helper()
	var n int
	require.NoError(t, shared.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM devices WHERE account_id = $1`, accountID).Scan(&n))
	return n
}

// A restart logs in again with the same device id: no new record and no
// notice. A new device makes one notice on the other devices, not on
// itself, and it stays seen once marked.
func TestNewDeviceNotice(t *testing.T) {
	baseURL, _ := newTestServer(t, auth.DefaultChallengeTTL)
	ctx := context.Background()

	phone := newClient(t, baseURL)
	require.NoError(t, phone.Signup(ctx, []byte("b")))
	require.Empty(t, newDevices(t, phone))

	restarted := sameIdentityNewInstance(t, baseURL, phone.Identity)
	restarted.DeviceID = phone.DeviceID
	require.NoError(t, restarted.Login(ctx))
	require.Equal(t, 1, deviceRows(t, phone.AccountID))
	require.Empty(t, newDevices(t, restarted))

	laptop := sameIdentityNewInstance(t, baseURL, phone.Identity)
	require.NoError(t, laptop.Login(ctx))
	require.Equal(t, 2, deviceRows(t, phone.AccountID))
	require.Empty(t, newDevices(t, laptop), "the device that signed in isn't told about itself, nor about older ones")

	seen := newDevices(t, phone)
	require.Len(t, seen, 1)
	first, err := time.Parse(time.RFC3339Nano, seen[0])
	require.NoError(t, err)
	require.WithinDuration(t, time.Now(), first, time.Minute)
	require.Equal(t, seen, newDevices(t, restarted), "the same device after a restart")

	require.NoError(t, phone.SeenDevices(ctx, seen[0]))
	require.Empty(t, newDevices(t, phone))
	require.Empty(t, newDevices(t, restarted))

	// The laptop restarting is no news; a third device is.
	again := sameIdentityNewInstance(t, baseURL, phone.Identity)
	again.DeviceID = laptop.DeviceID
	require.NoError(t, again.Login(ctx))
	require.Empty(t, newDevices(t, phone))

	tablet := sameIdentityNewInstance(t, baseURL, phone.Identity)
	require.NoError(t, tablet.Login(ctx))
	require.Len(t, newDevices(t, phone), 1)
	require.Len(t, newDevices(t, laptop), 1)

	// Marking an older time seen doesn't move back.
	require.NoError(t, phone.SeenDevices(ctx, newDevices(t, phone)[0]))
	require.NoError(t, phone.SeenDevices(ctx, seen[0]))
	require.Empty(t, newDevices(t, phone))
}

// An older app sends no device id. Each of its logins counts as a new
// device, so leaving the id out can't hide a sign-in.
func TestLoginWithoutDeviceIDIsANewDevice(t *testing.T) {
	baseURL, _ := newTestServer(t, auth.DefaultChallengeTTL)
	ctx := context.Background()

	phone := newClient(t, baseURL)
	require.NoError(t, phone.Signup(ctx, []byte("b")))

	old := sameIdentityNewInstance(t, baseURL, phone.Identity)
	old.DeviceID = nil
	require.NoError(t, old.Login(ctx))
	require.NoError(t, old.Login(ctx))
	require.Len(t, newDevices(t, phone), 2)
	require.Empty(t, newDevices(t, old), "a session without a device id has no notices")
	require.NoError(t, old.SeenDevices(ctx, time.Now().Format(time.RFC3339Nano)))

	bad := sameIdentityNewInstance(t, baseURL, phone.Identity)
	bad.DeviceID = []byte("short")
	requireAPIError(t, bad.Login(ctx), "bad_request")
}

// In the window after the update that brought device ids, every device
// signs in with one for the first time: none of them makes a notice.
func TestNoDeviceNoticeInGraceWindow(t *testing.T) {
	_, pool := newTestServer(t, auth.DefaultChallengeTTL)
	ts := httptest.NewUnstartedServer(nil)
	ts.Config.Handler = newServer(t, pool, server.Options{
		Origin: testOrigin, PublicURL: "http://" + ts.Listener.Addr().String(),
		TrustedProxies: testProxies, Limits: testLimits, DeviceNoticeGrace: 365 * 24 * time.Hour,
	})
	ts.Start()
	t.Cleanup(ts.Close)
	ctx := context.Background()

	phone := newClient(t, ts.URL)
	require.NoError(t, phone.Signup(ctx, []byte("b")))
	laptop := sameIdentityNewInstance(t, ts.URL, phone.Identity)
	require.NoError(t, laptop.Login(ctx))
	require.Equal(t, 2, deviceRows(t, phone.AccountID))
	require.Empty(t, newDevices(t, phone))
}

// Deleting the account deletes its device records.
func TestAccountDeletionDeletesDevices(t *testing.T) {
	baseURL, _ := newTestServer(t, auth.DefaultChallengeTTL)
	ctx := context.Background()

	c := newClient(t, baseURL)
	require.NoError(t, c.Signup(ctx, []byte("b")))
	require.NoError(t, sameIdentityNewInstance(t, baseURL, c.Identity).Login(ctx))
	require.Equal(t, 2, deviceRows(t, c.AccountID))

	require.NoError(t, c.DeleteAccount(ctx))
	require.Zero(t, deviceRows(t, c.AccountID))
}

// A login keeps the app version and system on its own session, and only
// in the app's exact format; any other login works and keeps nothing.
func TestLoginKeepsTheAppVersionAndSystem(t *testing.T) {
	baseURL, _ := newTestServer(t, auth.DefaultChallengeTTL)
	ctx := context.Background()
	stored := func(accountID string) (out []string) {
		rows, err := shared.pool.Query(ctx,
			`SELECT COALESCE(user_agent, 'null') FROM sessions WHERE account_id = $1 ORDER BY created_at`, accountID)
		require.NoError(t, err)
		out, err = pgx.CollectRows(rows, pgx.RowTo[string])
		require.NoError(t, err)
		return out
	}

	c := newClient(t, baseURL)
	c.Header = http.Header{"User-Agent": {"Runer/0.5.5 (windows)"}}
	require.NoError(t, c.Signup(ctx, []byte("b")))
	require.Equal(t, []string{"Runer/0.5.5 (windows)"}, stored(c.AccountID))

	c.Header.Set("User-Agent", "Runer/0.5.6 (windows)")
	_, err := c.GetAccount(ctx)
	require.NoError(t, err)
	require.Equal(t, []string{"Runer/0.5.5 (windows)"}, stored(c.AccountID), "only a login sets it")

	require.NoError(t, c.Login(ctx))
	for _, other := range []string{"", "Mozilla/5.0 (Windows NT 10.0)"} {
		c.Header.Set("User-Agent", other)
		require.NoError(t, c.Login(ctx))
	}
	require.Equal(t, []string{"Runer/0.5.5 (windows)", "Runer/0.5.6 (windows)", "null", "null"}, stored(c.AccountID))
}
