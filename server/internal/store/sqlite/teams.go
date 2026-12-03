package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"sshpro/server/internal/store"
)

func insertTeam(ctx context.Context, q querier, now time.Time, teamID string, personal bool, ownerID string, wrappedKey []byte) error {
	if _, err := q.ExecContext(ctx, `INSERT INTO teams (id, personal, created_at) VALUES (?, ?, ?)`, teamID, personal, ms(now)); err != nil {
		return err
	}
	if _, err := q.ExecContext(ctx, `
		INSERT INTO memberships (team_id, user_id, role, wrapped_key, added_at) VALUES (?, ?, 'admin', ?, ?)`,
		teamID, ownerID, wrappedKey, ms(now)); err != nil {
		return err
	}
	return audit(ctx, q, now, teamID, ownerID, store.AuditTeamCreated, "", "")
}

// Memberships lists the user's teams, personal first.
func (s *Store) Memberships(ctx context.Context, userID string) ([]store.Membership, error) {
	rows, err := s.r.QueryContext(ctx, `
		SELECT t.id, t.personal, m.role, t.key_version, m.wrapped_key, t.seq
		FROM memberships m JOIN teams t ON t.id = m.team_id
		WHERE m.user_id = ? ORDER BY t.personal DESC, m.added_at, t.id`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []store.Membership{}
	for rows.Next() {
		var m store.Membership
		if err := rows.Scan(&m.TeamID, &m.Personal, &m.Role, &m.KeyVersion, &m.WrappedKey, &m.Seq); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// CreateTeam creates a shared team with the actor as its admin.
func (s *Store) CreateTeam(ctx context.Context, actorID, teamID string, wrappedKey []byte) (*store.Membership, error) {
	now := s.now()
	err := s.tx(ctx, func(tx *sql.Tx) error {
		if taken, err := exists(ctx, tx, `SELECT 1 FROM teams WHERE id = ?`, teamID); err != nil {
			return err
		} else if taken {
			return store.Conflict("id_taken")
		}
		return insertTeam(ctx, tx, now, teamID, false, actorID, wrappedKey)
	})
	if err != nil {
		return nil, err
	}
	return &store.Membership{TeamID: teamID, Role: store.RoleAdmin, KeyVersion: 1, WrappedKey: wrappedKey}, nil
}

// DeleteTeam removes a shared team and everything in it.
func (s *Store) DeleteTeam(ctx context.Context, actorID, teamID string) error {
	now := s.now()
	return s.tx(ctx, func(tx *sql.Tx) error {
		a, err := adminAccess(ctx, tx, teamID, actorID)
		if err != nil {
			return err
		}
		if a.personal {
			return store.Forbidden("personal_team")
		}
		if err := audit(ctx, tx, now, teamID, actorID, store.AuditTeamDeleted, "", ""); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `DELETE FROM teams WHERE id = ?`, teamID)
		return err
	})
}

const memberQuery = `
	SELECT u.id, u.email, u.public_key, m.role, m.added_at
	FROM memberships m JOIN users u ON u.id = m.user_id
	WHERE m.team_id = ?`

func scanMember(sc interface{ Scan(...any) error }) (*store.Member, error) {
	var m store.Member
	var added int64
	if err := sc.Scan(&m.UserID, &m.Email, &m.PublicKey, &m.Role, &added); err != nil {
		return nil, err
	}
	m.AddedAt = fromMs(added)
	return &m, nil
}

func getMember(ctx context.Context, q querier, teamID, userID string) (*store.Member, error) {
	m, err := scanMember(q.QueryRowContext(ctx, memberQuery+` AND m.user_id = ?`, teamID, userID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.NotFound("member_not_found")
	}
	return m, err
}

// ListMembers lists the team's members; any member may call it.
func (s *Store) ListMembers(ctx context.Context, actorID, teamID string) ([]store.Member, error) {
	out := []store.Member{}
	err := s.readTx(ctx, func(tx *sql.Tx) error {
		if _, err := teamAccess(ctx, tx, teamID, actorID); err != nil {
			return err
		}
		rows, err := tx.QueryContext(ctx, memberQuery+` ORDER BY m.added_at, u.id`, teamID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			m, err := scanMember(rows)
			if err != nil {
				return err
			}
			out = append(out, *m)
		}
		return rows.Err()
	})
	return out, err
}

// AddMember adds a user to a shared team with the current key wrapped for them.
func (s *Store) AddMember(ctx context.Context, actorID, teamID, userID, role string, keyVersion int64, wrappedKey []byte) (*store.Member, error) {
	now := s.now()
	var out *store.Member
	err := s.tx(ctx, func(tx *sql.Tx) error {
		a, err := adminAccess(ctx, tx, teamID, actorID)
		if err != nil {
			return err
		}
		if a.personal {
			return store.Forbidden("personal_team")
		}
		if found, err := exists(ctx, tx, `SELECT 1 FROM users WHERE id = ?`, userID); err != nil {
			return err
		} else if !found {
			return store.NotFound("user_not_found")
		}
		if member, err := exists(ctx, tx, `SELECT 1 FROM memberships WHERE team_id = ? AND user_id = ?`, teamID, userID); err != nil {
			return err
		} else if member {
			return store.Conflict("already_member")
		}
		// A key wrapped for a version that is no longer current would be useless.
		if keyVersion != a.keyVersion {
			return store.Conflict("key_version_mismatch")
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO memberships (team_id, user_id, role, wrapped_key, added_at) VALUES (?, ?, ?, ?, ?)`,
			teamID, userID, role, wrappedKey, ms(now)); err != nil {
			return err
		}
		if err := audit(ctx, tx, now, teamID, actorID, store.AuditMemberAdded, userID, "role="+role); err != nil {
			return err
		}
		out, err = getMember(ctx, tx, teamID, userID)
		return err
	})
	return out, err
}

// UpdateMemberRole changes a member's role, keeping at least one admin.
func (s *Store) UpdateMemberRole(ctx context.Context, actorID, teamID, userID, role string) (*store.Member, error) {
	now := s.now()
	var out *store.Member
	err := s.tx(ctx, func(tx *sql.Tx) error {
		a, err := adminAccess(ctx, tx, teamID, actorID)
		if err != nil {
			return err
		}
		if a.personal {
			return store.Forbidden("personal_team")
		}
		cur, err := getMember(ctx, tx, teamID, userID)
		if err != nil {
			return err
		}
		if cur.Role == role {
			out = cur
			return nil
		}
		if cur.Role == store.RoleAdmin {
			var admins int
			if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM memberships WHERE team_id = ? AND role = 'admin'`, teamID).Scan(&admins); err != nil {
				return err
			}
			if admins <= 1 {
				return store.Conflict("last_admin")
			}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE memberships SET role = ? WHERE team_id = ? AND user_id = ?`, role, teamID, userID); err != nil {
			return err
		}
		if err := audit(ctx, tx, now, teamID, actorID, store.AuditRoleChanged, userID, "from="+cur.Role+" to="+role); err != nil {
			return err
		}
		cur.Role = role
		out = cur
		return nil
	})
	return out, err
}

// RotateKey atomically replaces the team key: drops the listed members,
// stores the new wrapped keys and replaces every live item blob.
func (s *Store) RotateKey(ctx context.Context, actorID, teamID string, p store.RotateParams) (*store.Membership, error) {
	now := s.now()
	var out *store.Membership
	err := s.tx(ctx, func(tx *sql.Tx) error {
		a, err := adminAccess(ctx, tx, teamID, actorID)
		if err != nil {
			return err
		}
		if p.BaseSeq != a.seq {
			return store.Conflict("stale_base_seq")
		}
		if p.NewKeyVersion != a.keyVersion+1 {
			return store.Conflict("key_version_mismatch")
		}

		// Remaining members = current members minus remove_members.
		remaining, err := stringSet(ctx, tx, `SELECT user_id FROM memberships WHERE team_id = ?`, teamID)
		if err != nil {
			return err
		}
		for _, id := range p.RemoveMembers {
			if id == actorID {
				return store.Conflict("cannot_remove_self")
			}
			if !remaining[id] { // unknown, or listed twice
				return store.Conflict("remove_members_mismatch")
			}
			delete(remaining, id)
		}
		if len(p.WrappedKeys) != len(remaining) {
			return store.Conflict("wrapped_keys_mismatch")
		}
		seen := make(map[string]bool, len(p.WrappedKeys))
		for _, wk := range p.WrappedKeys {
			if !remaining[wk.UserID] || seen[wk.UserID] {
				return store.Conflict("wrapped_keys_mismatch")
			}
			seen[wk.UserID] = true
		}

		// Items = exactly the live items.
		live, err := stringSet(ctx, tx, `SELECT id FROM items WHERE team_id = ? AND deleted = 0`, teamID)
		if err != nil {
			return err
		}
		if len(p.Items) != len(live) {
			return store.Conflict("items_mismatch")
		}
		seen = make(map[string]bool, len(p.Items))
		for _, it := range p.Items {
			if !live[it.ID] || seen[it.ID] {
				return store.Conflict("items_mismatch")
			}
			seen[it.ID] = true
		}

		for _, id := range p.RemoveMembers {
			if _, err := tx.ExecContext(ctx, `DELETE FROM memberships WHERE team_id = ? AND user_id = ?`, teamID, id); err != nil {
				return err
			}
			if err := audit(ctx, tx, now, teamID, actorID, store.AuditMemberRemoved, id, ""); err != nil {
				return err
			}
		}
		var own []byte
		for _, wk := range p.WrappedKeys {
			if _, err := tx.ExecContext(ctx, `UPDATE memberships SET wrapped_key = ? WHERE team_id = ? AND user_id = ?`, wk.Key, teamID, wk.UserID); err != nil {
				return err
			}
			if wk.UserID == actorID {
				own = wk.Key
			}
		}
		seq := a.seq
		for _, it := range p.Items {
			seq++
			if _, err := tx.ExecContext(ctx, `
				UPDATE items SET rev = rev + 1, seq = ?, key_version = ?, blob = ?, updated_at = ?, updated_by = ?
				WHERE team_id = ? AND id = ?`,
				seq, p.NewKeyVersion, it.Blob, ms(now), actorID, teamID, it.ID); err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE teams SET key_version = ?, seq = ? WHERE id = ?`, p.NewKeyVersion, seq, teamID); err != nil {
			return err
		}
		if err := audit(ctx, tx, now, teamID, actorID, store.AuditKeyRotated, "", ""); err != nil {
			return err
		}
		out = &store.Membership{
			TeamID: teamID, Personal: a.personal, Role: a.role,
			KeyVersion: p.NewKeyVersion, WrappedKey: own, Seq: seq,
		}
		return nil
	})
	return out, err
}

func stringSet(ctx context.Context, q querier, query string, args ...any) (map[string]bool, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	set := map[string]bool{}
	for rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		set[v] = true
	}
	return set, rows.Err()
}

// ListAudit returns the team's audit events, newest first. A zero before
// means no upper bound.
func (s *Store) ListAudit(ctx context.Context, actorID, teamID string, before time.Time, limit int) ([]store.AuditEvent, error) {
	out := []store.AuditEvent{}
	err := s.readTx(ctx, func(tx *sql.Tx) error {
		if _, err := adminAccess(ctx, tx, teamID, actorID); err != nil {
			return err
		}
		bound := int64(1<<63 - 1)
		if !before.IsZero() {
			bound = ms(before)
		}
		rows, err := tx.QueryContext(ctx, `
			SELECT id, at, actor_id, action, COALESCE(target_user_id, ''), COALESCE(detail, '')
			FROM audit_events WHERE team_id = ? AND at < ?
			ORDER BY at DESC, id DESC LIMIT ?`, teamID, bound, limit)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var e store.AuditEvent
			var at int64
			if err := rows.Scan(&e.ID, &at, &e.ActorID, &e.Action, &e.TargetUserID, &e.Detail); err != nil {
				return err
			}
			e.At = fromMs(at)
			out = append(out, e)
		}
		return rows.Err()
	})
	return out, err
}
