package store_test

import (
	"context"
	"testing"

	"runer-api/internal/limits"
	"runer-api/internal/store"
	"runer-api/internal/store/storetest"

	"github.com/stretchr/testify/require"
)

func TestReadStats(t *testing.T) {
	ctx := context.Background()
	pool, err := store.Open(ctx, storetest.StartPostgres(t))
	require.NoError(t, err)
	t.Cleanup(pool.Close)
	plan := limits.Plan{ListsPerAccount: 2, PeoplePerList: 1}

	empty, err := store.ReadStats(ctx, pool, plan)
	require.NoError(t, err)
	require.Equal(t, store.Stats{}, empty)

	exec := func(sql string, args ...any) {
		t.Helper()
		_, err := pool.Exec(ctx, sql, args...)
		require.NoError(t, err)
	}
	// Four accounts, last seen now, 3, 20 and 60 days ago; only the first
	// is new.
	var ids, keys [4][]byte
	for i, age := range []string{"0 days", "3 days", "20 days", "60 days"} {
		ids[i], keys[i] = seedAccount(t, ctx, pool)
		exec(`UPDATE accounts SET last_seen_at = now() - $2::text::interval,
			created_at = now() - $2::text::interval WHERE id = $1`, uuidString(ids[i]), age)
	}
	list := func(owner int) string {
		return seedList(t, ctx, pool, ids[owner], keys[owner])
	}
	join := func(l string, i int) {
		exec(`INSERT INTO memberships (group_id, account_id, identity_sign_pub, role)
			VALUES ($1, $2, $3, 'member')`, l, uuidString(ids[i]), keys[i])
	}

	// An Inbox counts neither as a list nor against the list limit.
	inbox := list(0)
	exec(`UPDATE accounts SET inbox_id = $1 WHERE id = $2`, inbox, uuidString(ids[0]))
	// Account 0 owns one list besides it, under the limit of two.
	shared := list(0)
	join(shared, 1)
	// Account 1 owns two lists, at the limit; account 2 three, over it.
	list(1)
	old := list(1)
	exec(`UPDATE groups SET created_at = now() - interval '2 days' WHERE id = $1`, old)
	over := list(2)
	join(over, 0)
	join(over, 1) // two people besides the owner, over the limit of one
	list(2)
	list(2)

	exec(`INSERT INTO devices (account_id, device_id, notify) VALUES ($1, 'a', false), ($1, 'b', false)`,
		uuidString(ids[0]))
	// One invite sent and taken today, one sent earlier and taken today,
	// one sent today and still open, one all in the past.
	exec(`INSERT INTO invites (id, group_id, package, expires_at, created_at, consumed_at) VALUES
		('a', $1, 'p', now(), now(), now()),
		('b', $1, 'p', now(), now() - interval '2 days', now()),
		('c', $1, 'p', now(), now(), NULL),
		('d', $1, 'p', now(), now() - interval '3 days', now() - interval '2 days')`, shared)
	exec(`INSERT INTO list_updates (list_id, seq, epoch, msg, created_at) VALUES
		($1, 1, 0, 'm', now()), ($1, 2, 0, 'm', now()), ($1, 3, 0, 'm', now() - interval '2 days')`, shared)

	got, err := store.ReadStats(ctx, pool, plan)
	require.NoError(t, err)
	require.Equal(t, store.Stats{
		Accounts: 4, AccountsNew24h: 1,
		Active24h: 1, Active7d: 2, Active30d: 3,
		Lists: 6, ListsNew24h: 5, ListsShared: 2,
		Devices:     2,
		InvitesSent: 2, InvitesTaken: 2,
		AccountsAtListLimit: 2, ListsAtMemberLimit: 2,
		ListWrites24h: 2,
	}, got)
}
