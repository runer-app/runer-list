package store

import (
	"context"
	"fmt"

	"runer-api/internal/limits"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Stats are totals over the whole database. Nothing in them is about a
// single account or list. "Lists" never count Inboxes.
type Stats struct {
	Accounts       int
	AccountsNew24h int
	// Active counts accounts seen within the window.
	Active24h    int
	Active7d     int
	Active30d    int
	Lists        int
	ListsNew24h  int
	ListsShared  int // lists with more than one member
	Devices      int
	InvitesSent  int // in the last 24h
	InvitesTaken int // consumed in the last 24h
	// At or over the plan's limit: a limit lowered since can leave some over.
	AccountsAtListLimit int
	ListsAtMemberLimit  int // members besides the owner; open invites aside
	ListWrites24h       int // updates, snapshots aside
}

// ReadStats counts Stats, all from one query and so from one snapshot of
// the database. plan holds the limits in force.
func ReadStats(ctx context.Context, pool *pgxpool.Pool, plan limits.Plan) (Stats, error) {
	var s Stats
	err := pool.QueryRow(ctx, `WITH
		lists AS (
			SELECT g.id, g.created_at FROM groups g
			WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.inbox_id = g.id)
		),
		members AS (
			SELECT m.group_id, count(*) AS n FROM memberships m
			JOIN lists l ON l.id = m.group_id
			GROUP BY m.group_id
		),
		owned AS (
			SELECT m.account_id, count(*) AS n FROM memberships m
			JOIN lists l ON l.id = m.group_id
			WHERE m.role = 'owner'
			GROUP BY m.account_id
		)
		SELECT
			(SELECT count(*) FROM accounts),
			(SELECT count(*) FROM accounts WHERE created_at > now() - interval '24 hours'),
			(SELECT count(*) FROM accounts WHERE last_seen_at > now() - interval '24 hours'),
			(SELECT count(*) FROM accounts WHERE last_seen_at > now() - interval '7 days'),
			(SELECT count(*) FROM accounts WHERE last_seen_at > now() - interval '30 days'),
			(SELECT count(*) FROM lists),
			(SELECT count(*) FROM lists WHERE created_at > now() - interval '24 hours'),
			(SELECT count(*) FROM members WHERE n > 1),
			(SELECT count(*) FROM devices),
			(SELECT count(*) FROM invites WHERE created_at > now() - interval '24 hours'),
			(SELECT count(*) FROM invites WHERE consumed_at > now() - interval '24 hours'),
			(SELECT count(*) FROM owned WHERE n >= $1),
			(SELECT count(*) FROM members WHERE n - 1 >= $2),
			(SELECT count(*) FROM list_updates WHERE created_at > now() - interval '24 hours')`,
		plan.ListsPerAccount, plan.PeoplePerList).Scan(
		&s.Accounts, &s.AccountsNew24h, &s.Active24h, &s.Active7d, &s.Active30d,
		&s.Lists, &s.ListsNew24h, &s.ListsShared, &s.Devices,
		&s.InvitesSent, &s.InvitesTaken,
		&s.AccountsAtListLimit, &s.ListsAtMemberLimit, &s.ListWrites24h)
	if err != nil {
		return Stats{}, fmt.Errorf("read stats: %w", err)
	}
	return s, nil
}
