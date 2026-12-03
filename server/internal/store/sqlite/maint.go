package sqlite

import (
	"context"
	"database/sql"
	"os"

	"sshpro/server/internal/store"
)

// Purge removes expired tombstones (remembering how far the purge reached, so
// stale cursors can be told to resync), old idempotency records, expired
// sessions and expired invites.
func (s *Store) Purge(ctx context.Context, p store.PurgeParams) error {
	now := ms(s.now())
	cutoff := ms(p.TombstonesBefore)
	return s.tx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `
			UPDATE teams SET purged_seq = MAX(purged_seq,
				(SELECT MAX(seq) FROM items WHERE team_id = teams.id AND deleted = 1 AND updated_at < ?))
			WHERE id IN (SELECT team_id FROM items WHERE deleted = 1 AND updated_at < ?)`, cutoff, cutoff); err != nil {
			return err
		}
		for _, stmt := range []struct {
			query string
			arg   int64
		}{
			{`DELETE FROM items WHERE deleted = 1 AND updated_at < ?`, cutoff},
			{`DELETE FROM applied_changes WHERE updated_at < ?`, ms(p.ChangesBefore)},
			{`DELETE FROM devices WHERE refresh_expires_at <= ?`, now},
			{`DELETE FROM invites WHERE expires_at <= ?`, now},
		} {
			if _, err := tx.ExecContext(ctx, stmt.query, stmt.arg); err != nil {
				return err
			}
		}
		return nil
	})
}

// Backup writes a consistent, compacted copy of the database to destPath,
// which must not exist.
func (s *Store) Backup(ctx context.Context, destPath string) error {
	if _, err := s.r.ExecContext(ctx, `VACUUM INTO ?`, destPath); err != nil {
		return err
	}
	return os.Chmod(destPath, 0o600)
}
