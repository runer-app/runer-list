package store_test

import (
	"context"
	"testing"

	"runer-api/internal/store"
	"runer-api/internal/store/storetest"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"
)

// A database from before X-Wing agreement keys (an account with a 32-byte
// X25519 key) is refused with ErrOldFormat, every time, and nothing in it is
// changed or deleted. A database without such data migrates, and from then
// on only X-Wing-sized keys can be stored.
func TestOldFormatDatabaseIsRefusedAndKept(t *testing.T) {
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, storetest.StartPostgres(t))
	require.NoError(t, err)
	t.Cleanup(pool.Close)
	require.NoError(t, store.MigrateUpTo(ctx, pool, "0008_devices.sql"))

	var id [16]byte
	require.NoError(t, pool.QueryRow(ctx, `INSERT INTO accounts (auth_pub, identity_sign_pub, identity_agree_pub, identity_bundle)
		VALUES ($1, $2, $3, 'bundle') RETURNING id`, randBytes(t, 32), randBytes(t, 32), randBytes(t, 32)).Scan(&id))

	for range 2 {
		err := store.Migrate(ctx, pool)
		require.ErrorIs(t, err, store.ErrOldFormat)
		require.ErrorContains(t, err, "empty database")
	}
	var accounts int
	require.NoError(t, pool.QueryRow(ctx, `SELECT count(*) FROM accounts`).Scan(&accounts))
	require.Equal(t, 1, accounts, "nothing deleted")
	var applied bool
	require.NoError(t, pool.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = '0009_xwing_agreement_keys.sql')`).Scan(&applied))
	require.False(t, applied)

	// Emptied by the admin, it migrates; old-sized keys can't come back.
	_, err = pool.Exec(ctx, `DELETE FROM accounts`)
	require.NoError(t, err)
	require.NoError(t, store.Migrate(ctx, pool))
	_, err = pool.Exec(ctx, `INSERT INTO accounts (auth_pub, identity_sign_pub, identity_agree_pub, identity_bundle)
		VALUES ($1, $2, $3, 'bundle')`, randBytes(t, 32), randBytes(t, 32), randBytes(t, 32))
	require.Error(t, err)
	seedAccount(t, ctx, pool)
}
