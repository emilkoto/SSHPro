package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"sort"

	"sshpro/server/internal/store"
)

const adminUserColumns = `id, email, is_server_admin, disabled, must_change_password, created_at, public_key`

// adminUsers loads accounts as server admins see them, ordered by email.
// An empty userID means all of them.
func adminUsers(ctx context.Context, q querier, userID string) ([]store.AdminUser, error) {
	rows, err := q.QueryContext(ctx, `
		SELECT `+adminUserColumns+` FROM users WHERE (? = '' OR id = ?) ORDER BY email`, userID, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []store.AdminUser{}
	index := map[string]int{}
	for rows.Next() {
		u := store.AdminUser{Teams: []store.UserTeam{}}
		var created int64
		if err := rows.Scan(&u.ID, &u.Email, &u.IsServerAdmin, &u.Disabled, &u.MustChangePassword, &created, &u.PublicKey); err != nil {
			return nil, err
		}
		u.CreatedAt = fromMs(created)
		index[u.ID] = len(out)
		out = append(out, u)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}

	teams, err := q.QueryContext(ctx, `
		SELECT m.user_id, t.id, t.personal, m.role, t.key_version
		FROM memberships m JOIN teams t ON t.id = m.team_id
		WHERE (? = '' OR m.user_id = ?) ORDER BY t.personal DESC, m.added_at, t.id`, userID, userID)
	if err != nil {
		return nil, err
	}
	defer teams.Close()
	for teams.Next() {
		var owner string
		var t store.UserTeam
		if err := teams.Scan(&owner, &t.TeamID, &t.Personal, &t.Role, &t.KeyVersion); err != nil {
			return nil, err
		}
		if i, ok := index[owner]; ok {
			out[i].Teams = append(out[i].Teams, t)
		}
	}
	return out, teams.Err()
}

func adminUser(ctx context.Context, q querier, userID string) (*store.AdminUser, error) {
	users, err := adminUsers(ctx, q, userID)
	if err != nil {
		return nil, err
	}
	if len(users) == 0 {
		return nil, store.NotFound("user_not_found")
	}
	return &users[0], nil
}

// checkGrants verifies that the actor may hand out every membership: they
// administer the team, it is a shared one and the key was wrapped for its
// current version.
func checkGrants(ctx context.Context, q querier, actorID string, grants []store.TeamGrant) error {
	for _, g := range grants {
		a, err := adminAccess(ctx, q, g.TeamID, actorID)
		if err != nil {
			return err
		}
		if a.personal {
			return store.Forbidden("personal_team")
		}
		if g.KeyVersion != a.keyVersion {
			return store.Conflict("key_version_mismatch")
		}
	}
	return nil
}

// setKeyMaterial replaces a user's credentials and key envelopes.
func setKeyMaterial(ctx context.Context, q querier, userID string, k store.KeyMaterial, mustChange bool) error {
	res, err := q.ExecContext(ctx, `
		UPDATE users SET auth_hash = ?, recovery_auth_hash = ?,
			kdf_memory_kib = ?, kdf_iterations = ?, kdf_parallelism = ?, kdf_salt = ?,
			public_key = ?, enc_private_key = ?, enc_private_key_recovery = ?, must_change_password = ?
		WHERE id = ?`,
		k.AuthHash, k.RecoveryAuthHash, k.KDF.MemoryKiB, k.KDF.Iterations, k.KDF.Parallelism, k.KDF.Salt,
		k.PublicKey, k.EncPrivateKey, k.EncPrivateKeyRecovery, mustChange, userID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return store.NotFound("user_not_found")
	}
	return nil
}

// CreateUser creates an account with a temporary password, its personal team
// and the given shared memberships. No session is created.
func (s *Store) CreateUser(ctx context.Context, p store.CreateUserParams) (*store.AdminUser, error) {
	now := s.now()
	var out *store.AdminUser
	err := s.tx(ctx, func(tx *sql.Tx) error {
		u := p.User
		if taken, err := exists(ctx, tx, `SELECT 1 FROM users WHERE email = ?`, u.Email); err != nil {
			return err
		} else if taken {
			return store.Conflict("email_taken")
		}
		if taken, err := exists(ctx, tx, `SELECT 1 FROM users WHERE id = ?`, u.ID); err != nil {
			return err
		} else if taken {
			return store.Conflict("id_taken")
		}
		if taken, err := exists(ctx, tx, `SELECT 1 FROM teams WHERE id = ?`, p.PersonalTeamID); err != nil {
			return err
		} else if taken {
			return store.Conflict("id_taken")
		}
		if err := checkGrants(ctx, tx, p.ActorID, p.Teams); err != nil {
			return err
		}

		// The account exists now: a pending invite for it is moot.
		if _, err := tx.ExecContext(ctx, `DELETE FROM invites WHERE email = ?`, u.Email); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO users (`+userColumns+`, must_change_password, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
			u.ID, u.Email, u.IsServerAdmin, u.AuthHash, u.RecoveryAuthHash,
			u.KDF.MemoryKiB, u.KDF.Iterations, u.KDF.Parallelism, u.KDF.Salt,
			u.PublicKey, u.EncPrivateKey, u.EncPrivateKeyRecovery, ms(now)); err != nil {
			return err
		}
		if err := insertTeam(ctx, tx, now, p.PersonalTeamID, true, u.ID, p.WrappedKey); err != nil {
			return err
		}
		for _, g := range p.Teams {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO memberships (team_id, user_id, role, wrapped_key, added_at) VALUES (?, ?, ?, ?, ?)`,
				g.TeamID, u.ID, g.Role, g.WrappedKey, ms(now)); err != nil {
				return err
			}
			if err := audit(ctx, tx, now, g.TeamID, p.ActorID, store.AuditMemberAdded, u.ID, "role="+g.Role); err != nil {
				return err
			}
		}
		var err error
		out, err = adminUser(ctx, tx, u.ID)
		return err
	})
	return out, err
}

// ListUsers returns every account, ordered by email.
func (s *Store) ListUsers(ctx context.Context) ([]store.AdminUser, error) {
	var out []store.AdminUser
	err := s.readTx(ctx, func(tx *sql.Tx) error {
		var err error
		out, err = adminUsers(ctx, tx, "")
		return err
	})
	return out, err
}

// UpdateUser enables/disables an account or changes its server-admin flag.
// Disabling revokes every session of the account. Nobody changes their own
// flags, and at least one enabled server admin always remains.
func (s *Store) UpdateUser(ctx context.Context, actorID, userID string, patch store.UserPatch) (*store.AdminUser, error) {
	var out *store.AdminUser
	err := s.tx(ctx, func(tx *sql.Tx) error {
		if userID == actorID {
			return store.Conflict("cannot_modify_self")
		}
		if found, err := exists(ctx, tx, `SELECT 1 FROM users WHERE id = ?`, userID); err != nil {
			return err
		} else if !found {
			return store.NotFound("user_not_found")
		}
		if patch.Disabled != nil {
			if _, err := tx.ExecContext(ctx, `UPDATE users SET disabled = ? WHERE id = ?`, *patch.Disabled, userID); err != nil {
				return err
			}
			if *patch.Disabled {
				if _, err := tx.ExecContext(ctx, `DELETE FROM devices WHERE user_id = ?`, userID); err != nil {
					return err
				}
			}
		}
		if patch.IsServerAdmin != nil {
			if _, err := tx.ExecContext(ctx, `UPDATE users SET is_server_admin = ? WHERE id = ?`, *patch.IsServerAdmin, userID); err != nil {
				return err
			}
		}
		// Checked on the outcome, so it also holds when two admins act on
		// each other at the same time.
		var admins int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM users WHERE is_server_admin = 1 AND disabled = 0`).Scan(&admins); err != nil {
			return err
		}
		if admins == 0 {
			return store.Conflict("last_admin")
		}
		var err error
		out, err = adminUser(ctx, tx, userID)
		return err
	})
	return out, err
}

// ResetUser replaces an account's key material with one generated by a
// server admin. The old private key is gone, so everything only it could
// open goes too: the personal team is emptied (as ordinary deletions) and
// re-keyed, and the shared memberships are replaced by the given grants.
func (s *Store) ResetUser(ctx context.Context, p store.ResetUserParams) (*store.AdminUser, error) {
	now := s.now()
	var out *store.AdminUser
	err := s.tx(ctx, func(tx *sql.Tx) error {
		if p.UserID == p.ActorID {
			return store.Conflict("cannot_modify_self")
		}
		var personalID string
		var keyVersion, seq int64
		err := tx.QueryRowContext(ctx, `
			SELECT t.id, t.key_version, t.seq FROM memberships m JOIN teams t ON t.id = m.team_id
			WHERE m.user_id = ? AND t.personal = 1`, p.UserID).Scan(&personalID, &keyVersion, &seq)
		if errors.Is(err, sql.ErrNoRows) {
			return store.NotFound("user_not_found")
		}
		if err != nil {
			return err
		}
		if p.PersonalKeyVersion != keyVersion+1 {
			return store.Conflict("key_version_mismatch")
		}
		if err := checkGrants(ctx, tx, p.ActorID, p.Teams); err != nil {
			return err
		}

		// Shared teams: drop what is not listed.
		current, err := stringSet(ctx, tx, `
			SELECT m.team_id FROM memberships m JOIN teams t ON t.id = m.team_id
			WHERE m.user_id = ? AND t.personal = 0`, p.UserID)
		if err != nil {
			return err
		}
		keep := make(map[string]bool, len(p.Teams))
		for _, g := range p.Teams {
			keep[g.TeamID] = true
		}
		var drop []string
		for id := range current {
			if !keep[id] {
				drop = append(drop, id)
			}
		}
		sort.Strings(drop)
		for _, teamID := range drop {
			if _, err := tx.ExecContext(ctx, `DELETE FROM memberships WHERE team_id = ? AND user_id = ?`, teamID, p.UserID); err != nil {
				return err
			}
			if err := audit(ctx, tx, now, teamID, p.ActorID, store.AuditMemberRemoved, p.UserID, ""); err != nil {
				return err
			}
			var members, admins int
			if err := tx.QueryRowContext(ctx, `
				SELECT COUNT(*), COALESCE(SUM(role = 'admin'), 0) FROM memberships WHERE team_id = ?`, teamID).
				Scan(&members, &admins); err != nil {
				return err
			}
			switch {
			case members == 0:
				// Nobody is left to open it.
				if err := audit(ctx, tx, now, teamID, p.ActorID, store.AuditTeamDeleted, "", ""); err != nil {
					return err
				}
				if _, err := tx.ExecContext(ctx, `DELETE FROM teams WHERE id = ?`, teamID); err != nil {
					return err
				}
			case admins == 0:
				return store.Conflict("last_admin")
			}
		}
		// Shared teams: add or re-wrap what is listed.
		for _, g := range p.Teams {
			if !current[g.TeamID] {
				if _, err := tx.ExecContext(ctx, `
					INSERT INTO memberships (team_id, user_id, role, wrapped_key, added_at) VALUES (?, ?, ?, ?, ?)`,
					g.TeamID, p.UserID, g.Role, g.WrappedKey, ms(now)); err != nil {
					return err
				}
				if err := audit(ctx, tx, now, g.TeamID, p.ActorID, store.AuditMemberAdded, p.UserID, "role="+g.Role); err != nil {
					return err
				}
				continue
			}
			var role string
			if err := tx.QueryRowContext(ctx, `SELECT role FROM memberships WHERE team_id = ? AND user_id = ?`, g.TeamID, p.UserID).Scan(&role); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `UPDATE memberships SET role = ?, wrapped_key = ? WHERE team_id = ? AND user_id = ?`,
				g.Role, g.WrappedKey, g.TeamID, p.UserID); err != nil {
				return err
			}
			if role != g.Role {
				if err := audit(ctx, tx, now, g.TeamID, p.ActorID, store.AuditRoleChanged, p.UserID, "from="+role+" to="+g.Role); err != nil {
					return err
				}
			}
		}

		// Personal team: nothing in it can be decrypted any more. Each live
		// item becomes a tombstone the way a pushed deletion would, so every
		// client converges through the change log.
		live, err := orderedIDs(ctx, tx, `SELECT id FROM items WHERE team_id = ? AND deleted = 0 ORDER BY seq`, personalID)
		if err != nil {
			return err
		}
		for _, id := range live {
			seq++
			if _, err := tx.ExecContext(ctx, `
				UPDATE items SET rev = rev + 1, seq = ?, key_version = ?, deleted = 1, blob = ?, updated_at = ?, updated_by = ?
				WHERE team_id = ? AND id = ?`,
				seq, p.PersonalKeyVersion, []byte{}, ms(now), p.ActorID, personalID, id); err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE teams SET key_version = ?, seq = ? WHERE id = ?`, p.PersonalKeyVersion, seq, personalID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE memberships SET wrapped_key = ? WHERE team_id = ? AND user_id = ?`,
			p.PersonalWrappedKey, personalID, p.UserID); err != nil {
			return err
		}
		if err := audit(ctx, tx, now, personalID, p.ActorID, store.AuditKeyRotated, p.UserID, "account reset"); err != nil {
			return err
		}

		if err := setKeyMaterial(ctx, tx, p.UserID, p.Keys, true); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM devices WHERE user_id = ?`, p.UserID); err != nil {
			return err
		}
		out, err = adminUser(ctx, tx, p.UserID)
		return err
	})
	return out, err
}

// Rekey replaces all of a user's key material and every team key wrapped for
// them, ends the temporary-password state and revokes their other sessions.
func (s *Store) Rekey(ctx context.Context, p store.RekeyParams) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		versions := map[string]int64{}
		rows, err := tx.QueryContext(ctx, `
			SELECT t.id, t.key_version FROM memberships m JOIN teams t ON t.id = m.team_id WHERE m.user_id = ?`, p.UserID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			var v int64
			if err := rows.Scan(&id, &v); err != nil {
				return err
			}
			versions[id] = v
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if err := rows.Close(); err != nil {
			return err
		}

		if len(p.WrappedKeys) != len(versions) {
			return store.Conflict("wrapped_keys_mismatch")
		}
		seen := make(map[string]bool, len(p.WrappedKeys))
		for _, wk := range p.WrappedKeys {
			if _, member := versions[wk.TeamID]; !member || seen[wk.TeamID] {
				return store.Conflict("wrapped_keys_mismatch")
			}
			seen[wk.TeamID] = true
		}
		for _, wk := range p.WrappedKeys {
			if wk.KeyVersion != versions[wk.TeamID] {
				return store.Conflict("key_version_mismatch")
			}
		}

		if err := setKeyMaterial(ctx, tx, p.UserID, p.Keys, false); err != nil {
			return err
		}
		for _, wk := range p.WrappedKeys {
			if _, err := tx.ExecContext(ctx, `UPDATE memberships SET wrapped_key = ? WHERE team_id = ? AND user_id = ?`,
				wk.WrappedKey, wk.TeamID, p.UserID); err != nil {
				return err
			}
		}
		_, err = tx.ExecContext(ctx, `DELETE FROM devices WHERE user_id = ? AND id <> ?`, p.UserID, p.KeepDeviceID)
		return err
	})
}

func orderedIDs(ctx context.Context, q querier, query string, args ...any) ([]string, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}
