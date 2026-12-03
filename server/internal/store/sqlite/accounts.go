package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"sshpro/server/internal/store"
)

const userColumns = `id, email, is_server_admin, auth_hash, recovery_auth_hash,
	kdf_memory_kib, kdf_iterations, kdf_parallelism, kdf_salt,
	public_key, enc_private_key, enc_private_key_recovery`

// userSelect is userColumns plus the flags that inserts leave to their defaults.
const userSelect = userColumns + `, disabled, must_change_password`

func scanUser(row *sql.Row) (*store.User, error) {
	var u store.User
	err := row.Scan(&u.ID, &u.Email, &u.IsServerAdmin, &u.AuthHash, &u.RecoveryAuthHash,
		&u.KDF.MemoryKiB, &u.KDF.Iterations, &u.KDF.Parallelism, &u.KDF.Salt,
		&u.PublicKey, &u.EncPrivateKey, &u.EncPrivateKeyRecovery,
		&u.Disabled, &u.MustChangePassword)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.NotFound("user_not_found")
	}
	if err != nil {
		return nil, err
	}
	return &u, nil
}

// UserByEmail returns the user with the given (normalised) email.
func (s *Store) UserByEmail(ctx context.Context, email string) (*store.User, error) {
	return scanUser(s.r.QueryRowContext(ctx, `SELECT `+userSelect+` FROM users WHERE email = ?`, email))
}

// UserByID returns the user with the given id.
func (s *Store) UserByID(ctx context.Context, id string) (*store.User, error) {
	return scanUser(s.r.QueryRowContext(ctx, `SELECT `+userSelect+` FROM users WHERE id = ?`, id))
}

// Register creates the user, their personal team and their first device.
func (s *Store) Register(ctx context.Context, p store.RegisterParams) error {
	now := s.now()
	return s.tx(ctx, func(tx *sql.Tx) error {
		var users int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM users`).Scan(&users); err != nil {
			return err
		}
		admin := false
		if users == 0 {
			// Only the bootstrap token can create the first account.
			if !p.BootstrapOK {
				return store.Forbidden("invalid_invite")
			}
			admin = true
		} else {
			var email string
			var expires int64
			err := tx.QueryRowContext(ctx, `SELECT email, expires_at FROM invites WHERE token_hash = ?`, p.InviteHash).
				Scan(&email, &expires)
			if errors.Is(err, sql.ErrNoRows) || (err == nil && (expires <= ms(now) || email != p.User.Email)) {
				return store.Forbidden("invalid_invite")
			}
			if err != nil {
				return err
			}
		}

		if taken, err := exists(ctx, tx, `SELECT 1 FROM users WHERE email = ?`, p.User.Email); err != nil {
			return err
		} else if taken {
			return store.Conflict("email_taken")
		}
		if taken, err := exists(ctx, tx, `SELECT 1 FROM users WHERE id = ?`, p.User.ID); err != nil {
			return err
		} else if taken {
			return store.Conflict("id_taken")
		}
		if taken, err := exists(ctx, tx, `SELECT 1 FROM teams WHERE id = ?`, p.PersonalTeamID); err != nil {
			return err
		} else if taken {
			return store.Conflict("id_taken")
		}

		// Invites are single use; drop any other pending one for this email too.
		if _, err := tx.ExecContext(ctx, `DELETE FROM invites WHERE email = ?`, p.User.Email); err != nil {
			return err
		}
		u := p.User
		if _, err := tx.ExecContext(ctx, `INSERT INTO users (`+userColumns+`, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			u.ID, u.Email, admin, u.AuthHash, u.RecoveryAuthHash,
			u.KDF.MemoryKiB, u.KDF.Iterations, u.KDF.Parallelism, u.KDF.Salt,
			u.PublicKey, u.EncPrivateKey, u.EncPrivateKeyRecovery, ms(now)); err != nil {
			return err
		}
		if err := insertTeam(ctx, tx, now, p.PersonalTeamID, true, u.ID, p.WrappedKey); err != nil {
			return err
		}
		return insertDevice(ctx, tx, now, u.ID, p.Device)
	})
}

// SetPassword replaces the password-derived material and revokes the user's
// sessions except KeepDeviceID.
func (s *Store) SetPassword(ctx context.Context, p store.PasswordParams) error {
	now := s.now()
	return s.tx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `
			UPDATE users SET auth_hash = ?, kdf_memory_kib = ?, kdf_iterations = ?, kdf_parallelism = ?,
				kdf_salt = ?, enc_private_key = ?
			WHERE id = ?`,
			p.AuthHash, p.KDF.MemoryKiB, p.KDF.Iterations, p.KDF.Parallelism, p.KDF.Salt, p.EncPrivateKey, p.UserID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return store.NotFound("user_not_found")
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM devices WHERE user_id = ? AND id <> ?`, p.UserID, p.KeepDeviceID); err != nil {
			return err
		}
		if p.NewDevice != nil {
			return insertDevice(ctx, tx, now, p.UserID, *p.NewDevice)
		}
		return nil
	})
}

func insertDevice(ctx context.Context, q querier, now time.Time, userID string, d store.NewDevice) error {
	if _, err := q.ExecContext(ctx, `
		INSERT INTO devices (id, user_id, name, access_hash, access_expires_at, refresh_expires_at, created_at, last_seen_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		d.ID, userID, d.Name, d.AccessHash, ms(d.AccessExpires), ms(d.RefreshExpires), ms(now), ms(now)); err != nil {
		return err
	}
	_, err := q.ExecContext(ctx, `INSERT INTO refresh_tokens (token_hash, device_id) VALUES (?, ?)`, d.RefreshHash, d.ID)
	return err
}

// CreateDevice starts a new device session for the user.
func (s *Store) CreateDevice(ctx context.Context, userID string, d store.NewDevice) error {
	now := s.now()
	return s.tx(ctx, func(tx *sql.Tx) error { return insertDevice(ctx, tx, now, userID, d) })
}

// lastSeenGranularity bounds how often a request turns into a write.
const lastSeenGranularity = time.Minute

// SessionByAccessHash resolves a live access token. Disabled accounts have
// no live tokens.
func (s *Store) SessionByAccessHash(ctx context.Context, hash []byte) (*store.Session, error) {
	now := s.now()
	var sess store.Session
	var expires, lastSeen int64
	var disabled bool
	err := s.r.QueryRowContext(ctx, `
		SELECT d.id, d.user_id, u.is_server_admin, u.must_change_password, u.disabled, d.access_expires_at, d.last_seen_at
		FROM devices d JOIN users u ON u.id = d.user_id
		WHERE d.access_hash = ?`, hash).
		Scan(&sess.DeviceID, &sess.UserID, &sess.IsServerAdmin, &sess.MustChangePassword, &disabled, &expires, &lastSeen)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (disabled || expires <= ms(now))) {
		return nil, store.Unauthorized("invalid_token")
	}
	if err != nil {
		return nil, err
	}
	if now.Sub(fromMs(lastSeen)) >= lastSeenGranularity {
		if _, err := s.w.ExecContext(ctx, `UPDATE devices SET last_seen_at = ? WHERE id = ?`, ms(now), sess.DeviceID); err != nil {
			return nil, err
		}
	}
	return &sess, nil
}

// RotateRefresh exchanges a refresh token for a new one. Presenting a token
// that was already rotated (or has expired) revokes the device.
func (s *Store) RotateRefresh(ctx context.Context, p store.RefreshParams) error {
	now := s.now()
	revoked := false
	err := s.tx(ctx, func(tx *sql.Tx) error {
		var deviceID string
		var rotated, disabled bool
		var expires int64
		err := tx.QueryRowContext(ctx, `
			SELECT rt.device_id, rt.rotated, d.refresh_expires_at, u.disabled
			FROM refresh_tokens rt JOIN devices d ON d.id = rt.device_id JOIN users u ON u.id = d.user_id
			WHERE rt.token_hash = ?`, p.OldRefreshHash).Scan(&deviceID, &rotated, &expires, &disabled)
		if errors.Is(err, sql.ErrNoRows) {
			return store.Unauthorized("invalid_token")
		}
		if err != nil {
			return err
		}
		if rotated || disabled || expires <= ms(now) {
			// Commit the revocation, then report the failure.
			revoked = true
			_, err := tx.ExecContext(ctx, `DELETE FROM devices WHERE id = ?`, deviceID)
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE refresh_tokens SET rotated = 1 WHERE token_hash = ?`, p.OldRefreshHash); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO refresh_tokens (token_hash, device_id) VALUES (?, ?)`, p.NewRefreshHash, deviceID); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `
			UPDATE devices SET access_hash = ?, access_expires_at = ?, refresh_expires_at = ?, last_seen_at = ?
			WHERE id = ?`, p.NewAccessHash, ms(p.AccessExpires), ms(p.RefreshExpires), ms(now), deviceID)
		return err
	})
	if err != nil {
		return err
	}
	if revoked {
		return store.Unauthorized("invalid_token")
	}
	return nil
}

// ListDevices returns the user's devices with a live session.
func (s *Store) ListDevices(ctx context.Context, userID string) ([]store.Device, error) {
	rows, err := s.r.QueryContext(ctx, `
		SELECT id, name, created_at, last_seen_at FROM devices
		WHERE user_id = ? AND refresh_expires_at > ? ORDER BY created_at, id`, userID, ms(s.now()))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []store.Device{}
	for rows.Next() {
		var d store.Device
		var created, seen int64
		if err := rows.Scan(&d.ID, &d.Name, &created, &seen); err != nil {
			return nil, err
		}
		d.CreatedAt, d.LastSeenAt = fromMs(created), fromMs(seen)
		out = append(out, d)
	}
	return out, rows.Err()
}

// DeleteDevice revokes one of the user's devices.
func (s *Store) DeleteDevice(ctx context.Context, userID, deviceID string) error {
	res, err := s.w.ExecContext(ctx, `DELETE FROM devices WHERE id = ? AND user_id = ?`, deviceID, userID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return store.NotFound("device_not_found")
	}
	return nil
}

// CreateInvite stores an invite, replacing any pending one for the same email.
func (s *Store) CreateInvite(ctx context.Context, inv store.Invite) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		if taken, err := exists(ctx, tx, `SELECT 1 FROM users WHERE email = ?`, inv.Email); err != nil {
			return err
		} else if taken {
			return store.Conflict("email_taken")
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM invites WHERE email = ?`, inv.Email); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `
			INSERT INTO invites (id, email, token_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
			inv.ID, inv.Email, inv.TokenHash, inv.CreatedBy, ms(inv.CreatedAt), ms(inv.ExpiresAt))
		return err
	})
}

// ListInvites returns the invites that can still be used.
func (s *Store) ListInvites(ctx context.Context) ([]store.Invite, error) {
	rows, err := s.r.QueryContext(ctx, `
		SELECT id, email, created_by, created_at, expires_at FROM invites
		WHERE expires_at > ? ORDER BY created_at, id`, ms(s.now()))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []store.Invite{}
	for rows.Next() {
		var inv store.Invite
		var created, expires int64
		if err := rows.Scan(&inv.ID, &inv.Email, &inv.CreatedBy, &created, &expires); err != nil {
			return nil, err
		}
		inv.CreatedAt, inv.ExpiresAt = fromMs(created), fromMs(expires)
		out = append(out, inv)
	}
	return out, rows.Err()
}

// DeleteInvite revokes an invite.
func (s *Store) DeleteInvite(ctx context.Context, id string) error {
	res, err := s.w.ExecContext(ctx, `DELETE FROM invites WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return store.NotFound("invite_not_found")
	}
	return nil
}
