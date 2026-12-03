package sqlite

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"

	"sshpro/server/internal/store"
)

const itemColumns = `id, rev, seq, key_version, deleted, blob, updated_at, updated_by`

func scanItem(sc interface{ Scan(...any) error }) (*store.Item, error) {
	var it store.Item
	var updated int64
	if err := sc.Scan(&it.ID, &it.Rev, &it.Seq, &it.KeyVersion, &it.Deleted, &it.Blob, &updated, &it.UpdatedBy); err != nil {
		return nil, err
	}
	it.UpdatedAt = fromMs(updated)
	return &it, nil
}

// getItem returns nil when the item does not exist.
func getItem(ctx context.Context, q querier, teamID, id string) (*store.Item, error) {
	it, err := scanItem(q.QueryRowContext(ctx, `SELECT `+itemColumns+` FROM items WHERE team_id = ? AND id = ?`, teamID, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return it, err
}

// PullChanges returns the items written after the cursor, in seq order. A
// page ends at limit items, or earlier once its blobs exceed maxBytes.
func (s *Store) PullChanges(ctx context.Context, actorID, teamID string, since int64, limit int, maxBytes int64) (*store.Page, error) {
	var size int64
	page := &store.Page{Items: []store.Item{}, NextCursor: since}
	err := s.readTx(ctx, func(tx *sql.Tx) error {
		a, err := teamAccess(ctx, tx, teamID, actorID)
		if err != nil {
			return err
		}
		// A cursor that predates a purged tombstone has missed a deletion; a
		// cursor ahead of the head belongs to another history (e.g. the
		// server was restored from a backup). Both need a full resync.
		if (since > 0 && since < a.purgedSeq) || since > a.seq {
			return store.Gone("cursor_expired")
		}
		rows, err := tx.QueryContext(ctx, `
			SELECT `+itemColumns+` FROM items WHERE team_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
			teamID, since, limit+1)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			it, err := scanItem(rows)
			if err != nil {
				return err
			}
			if len(page.Items) == limit || (maxBytes > 0 && size >= maxBytes) {
				page.HasMore = true
				break
			}
			page.Items = append(page.Items, *it)
			page.NextCursor = it.Seq
			size += int64(len(it.Blob))
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if !page.HasMore {
			page.NextCursor = a.seq
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return page, nil
}

// PushChanges evaluates each change independently, in order.
func (s *Store) PushChanges(ctx context.Context, actorID, teamID string, changes []store.Change) ([]store.ChangeResult, error) {
	now := s.now()
	results := make([]store.ChangeResult, 0, len(changes))
	err := s.tx(ctx, func(tx *sql.Tx) error {
		a, err := teamAccess(ctx, tx, teamID, actorID)
		if err != nil {
			return err
		}
		seq := a.seq
		for _, c := range changes {
			res := store.ChangeResult{ChangeID: c.ChangeID}
			if a.role == store.RoleReadonly {
				res.Status = store.StatusForbidden
				results = append(results, res)
				continue
			}

			// Replay of a change that was already applied: answer as the
			// first time, without writing.
			prior, priorHash, err := appliedChange(ctx, tx, teamID, c.ChangeID)
			if err != nil {
				return err
			}
			blobHash := sha256.Sum256(c.Blob)
			if prior != nil {
				if prior.ID == c.ID && bytes.Equal(priorHash, blobHash[:]) {
					prior.Blob = c.Blob
					res.Status, res.Item = store.StatusApplied, prior
				} else {
					// The change_id was reused for a different write.
					res.Status = store.StatusConflict
					if res.Item, err = getItem(ctx, tx, teamID, c.ID); err != nil {
						return err
					}
				}
				results = append(results, res)
				continue
			}

			if c.KeyVersion != a.keyVersion {
				res.Status = store.StatusStaleKey
				results = append(results, res)
				continue
			}

			cur, err := getItem(ctx, tx, teamID, c.ID)
			if err != nil {
				return err
			}
			var rev int64
			if cur != nil {
				rev = cur.Rev
			}
			if c.BaseRev != rev {
				res.Status, res.Item = store.StatusConflict, cur
				results = append(results, res)
				continue
			}

			seq++
			it := &store.Item{
				ID: c.ID, Rev: rev + 1, Seq: seq, KeyVersion: c.KeyVersion,
				Deleted: c.Deleted, Blob: c.Blob, UpdatedAt: fromMs(ms(now)), UpdatedBy: actorID,
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO items (team_id, id, rev, seq, key_version, deleted, blob, updated_at, updated_by)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (team_id, id) DO UPDATE SET rev = excluded.rev, seq = excluded.seq,
					key_version = excluded.key_version, deleted = excluded.deleted, blob = excluded.blob,
					updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
				teamID, it.ID, it.Rev, it.Seq, it.KeyVersion, it.Deleted, it.Blob, ms(now), actorID); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO applied_changes (team_id, change_id, item_id, blob_hash, rev, seq, key_version, deleted, updated_at, updated_by)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				teamID, c.ChangeID, it.ID, blobHash[:], it.Rev, it.Seq, it.KeyVersion, it.Deleted, ms(now), actorID); err != nil {
				return err
			}
			res.Status, res.Item = store.StatusApplied, it
			results = append(results, res)
		}
		if seq != a.seq {
			if _, err := tx.ExecContext(ctx, `UPDATE teams SET seq = ? WHERE id = ?`, seq, teamID); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return results, nil
}

// appliedChange returns the item state recorded for an applied change_id
// (without blob) and the hash of the blob it carried, or nil.
func appliedChange(ctx context.Context, q querier, teamID, changeID string) (*store.Item, []byte, error) {
	var it store.Item
	var hash []byte
	var updated int64
	err := q.QueryRowContext(ctx, `
		SELECT item_id, blob_hash, rev, seq, key_version, deleted, updated_at, updated_by
		FROM applied_changes WHERE team_id = ? AND change_id = ?`, teamID, changeID).
		Scan(&it.ID, &hash, &it.Rev, &it.Seq, &it.KeyVersion, &it.Deleted, &updated, &it.UpdatedBy)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	it.UpdatedAt = fromMs(updated)
	return &it, hash, nil
}
