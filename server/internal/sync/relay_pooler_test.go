package sync

import (
	"testing"

	"runer-api/internal/store"

	"github.com/stretchr/testify/require"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/modules/postgres"
	"github.com/testcontainers/testcontainers-go/network"
	"github.com/testcontainers/testcontainers-go/wait"
)

// Behind PgBouncer in transaction mode LISTEN is accepted but never
// delivers: start must fail at once and say why.
func TestRelayStartFailsBehindTransactionPooler(t *testing.T) {
	ctx := t.Context()
	net, err := network.New(ctx)
	require.NoError(t, err)
	testcontainers.CleanupNetwork(t, net)

	pg, err := postgres.Run(ctx, "postgres:18-alpine",
		postgres.WithDatabase("runer"), postgres.WithUsername("postgres"), postgres.WithPassword("postgres"),
		postgres.BasicWaitStrategies(),
		network.WithNetwork([]string{"db"}, net))
	require.NoError(t, err)
	testcontainers.CleanupContainer(t, pg)

	pgb, err := testcontainers.Run(ctx, "edoburu/pgbouncer:latest",
		network.WithNetwork([]string{"pgbouncer"}, net),
		testcontainers.WithExposedPorts("5432/tcp"),
		testcontainers.WithEnv(map[string]string{
			"DB_HOST": "db", "DB_USER": "postgres", "DB_PASSWORD": "postgres", "DB_NAME": "runer",
			"POOL_MODE": "transaction", "AUTH_TYPE": "scram-sha-256", "ADMIN_USERS": "postgres",
		}),
		testcontainers.WithWaitStrategy(wait.ForListeningPort("5432/tcp")))
	testcontainers.CleanupContainer(t, pgb)
	require.NoError(t, err)

	host, err := pgb.Host(ctx)
	require.NoError(t, err)
	port, err := pgb.MappedPort(ctx, "5432/tcp")
	require.NoError(t, err)
	pool, err := store.Open(ctx, "postgres://postgres:postgres@"+host+":"+port.Port()+"/runer?sslmode=disable")
	require.NoError(t, err)
	t.Cleanup(pool.Close)

	r := newRelay(pool, store.NewUpdates(pool), newHub(10))
	err = r.start(ctx)
	require.ErrorContains(t, err, "transaction mode")
	require.ErrorContains(t, err, "docs/self-hosting.md")
}
