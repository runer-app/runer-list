package store

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// NewDevices is when each of the account's other devices was first seen,
// oldest first: those that make a notice and that deviceID hasn't seen yet.
// A device sees none from before its own first sign-in.
func (s *Sessions) NewDevices(ctx context.Context, accountID string, deviceID []byte) ([]time.Time, error) {
	rows, err := s.pool.Query(ctx, `SELECT d.first_seen_at FROM devices d
		JOIN devices me ON me.account_id = d.account_id AND me.device_id = $2
		WHERE d.account_id = $1 AND d.device_id != $2 AND d.notify AND d.first_seen_at > me.notices_seen_at
		ORDER BY d.first_seen_at`, accountID, deviceID)
	if err != nil {
		return nil, fmt.Errorf("list new devices: %w", err)
	}
	seen, err := pgx.CollectRows(rows, pgx.RowTo[time.Time])
	if err != nil {
		return nil, fmt.Errorf("list new devices: %w", err)
	}
	return seen, nil
}

// SeenDevices marks the notices up to until as seen on deviceID. It only
// moves forward, so a device that signed in after the notices were fetched
// is still new.
func (s *Sessions) SeenDevices(ctx context.Context, accountID string, deviceID []byte, until time.Time) error {
	if _, err := s.pool.Exec(ctx, `UPDATE devices SET notices_seen_at = GREATEST(notices_seen_at, $3)
		WHERE account_id = $1 AND device_id = $2`, accountID, deviceID, until); err != nil {
		return fmt.Errorf("mark devices seen: %w", err)
	}
	return nil
}
