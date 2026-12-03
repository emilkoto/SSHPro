// Package sqlite implements store.Store on a single SQLite file.
//
// Writes go through one connection (so they are serialised and every write
// transaction takes the lock up front); reads use a small separate pool and
// see WAL snapshots.
package sqlite

import (
	"context"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	_ "modernc.org/sqlite" // database/sql driver

	"sshpro/server/internal/store"
)

//go:embed migrations/*.sql
var migrationFS embed.FS

// FileName is the database file inside the data directory.
const FileName = "sshpro.db"

// Store is the SQLite-backed store.
type Store struct {
	w   *sql.DB
	r   *sql.DB
	now func() time.Time
}

var _ store.Store = (*Store)(nil)

// Open opens (creating if needed) the database in dataDir and applies pending
// migrations. now may be nil.
func Open(ctx context.Context, dataDir string, now func() time.Time) (*Store, error) {
	if now == nil {
		now = time.Now
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, fmt.Errorf("create data dir: %w", err)
	}
	path := filepath.Join(dataDir, FileName)
	const pragmas = "_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=synchronous(NORMAL)"

	w, err := sql.Open("sqlite", "file:"+path+"?_txlock=immediate&"+pragmas)
	if err != nil {
		return nil, err
	}
	w.SetMaxOpenConns(1)
	s := &Store{w: w, now: now}
	if err := s.migrate(ctx); err != nil {
		_ = w.Close()
		return nil, err
	}
	// The file holds account metadata and key material envelopes.
	_ = os.Chmod(path, 0o600)

	r, err := sql.Open("sqlite", "file:"+path+"?"+pragmas)
	if err != nil {
		_ = w.Close()
		return nil, err
	}
	r.SetMaxOpenConns(4)
	s.r = r
	if err := r.PingContext(ctx); err != nil {
		_ = s.Close()
		return nil, err
	}
	return s, nil
}

// Close releases the database.
func (s *Store) Close() error {
	var err error
	if s.r != nil {
		err = s.r.Close()
	}
	return errors.Join(err, s.w.Close())
}

func (s *Store) migrate(ctx context.Context) error {
	if _, err := s.w.ExecContext(ctx,
		`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`); err != nil {
		return fmt.Errorf("migrations table: %w", err)
	}
	names, err := fs.Glob(migrationFS, "migrations/*.sql")
	if err != nil {
		return err
	}
	sort.Strings(names)
	for _, name := range names {
		base := filepath.Base(name)
		version, err := strconv.Atoi(strings.SplitN(base, "_", 2)[0])
		if err != nil {
			return fmt.Errorf("migration %s: name must start with a number", base)
		}
		body, err := migrationFS.ReadFile(name)
		if err != nil {
			return err
		}
		err = s.tx(ctx, func(tx *sql.Tx) error {
			var n int
			if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM schema_migrations WHERE version = ?`, version).Scan(&n); err != nil {
				return err
			}
			if n > 0 {
				return nil
			}
			if _, err := tx.ExecContext(ctx, string(body)); err != nil {
				return err
			}
			_, err := tx.ExecContext(ctx, `INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)`, version, ms(s.now()))
			return err
		})
		if err != nil {
			return fmt.Errorf("migration %s: %w", base, err)
		}
	}
	return nil
}

// tx runs fn in a write transaction, committing when it returns nil.
func (s *Store) tx(ctx context.Context, fn func(tx *sql.Tx) error) error {
	tx, err := s.w.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

// readTx runs fn against a consistent read snapshot.
func (s *Store) readTx(ctx context.Context, fn func(tx *sql.Tx) error) error {
	tx, err := s.r.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	return fn(tx)
}

// querier is satisfied by *sql.DB and *sql.Tx.
type querier interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func ms(t time.Time) int64 { return t.UnixMilli() }

func fromMs(v int64) time.Time { return time.UnixMilli(v).UTC() }

func newID() string {
	id, err := uuid.NewV7()
	if err != nil {
		panic(err) // crypto/rand failure
	}
	return id.String()
}

func exists(ctx context.Context, q querier, query string, args ...any) (bool, error) {
	var one int
	err := q.QueryRowContext(ctx, query, args...).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// access is what a team route needs to know about the caller.
type access struct {
	role       string
	wrappedKey []byte
	personal   bool
	keyVersion int64
	seq        int64
	purgedSeq  int64
}

// teamAccess loads the caller's membership. Unknown teams and teams the
// caller does not belong to are indistinguishable.
func teamAccess(ctx context.Context, q querier, teamID, userID string) (*access, error) {
	var a access
	err := q.QueryRowContext(ctx, `
		SELECT m.role, m.wrapped_key, t.personal, t.key_version, t.seq, t.purged_seq
		FROM memberships m JOIN teams t ON t.id = m.team_id
		WHERE m.team_id = ? AND m.user_id = ?`, teamID, userID).
		Scan(&a.role, &a.wrappedKey, &a.personal, &a.keyVersion, &a.seq, &a.purgedSeq)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.NotFound("not_found")
	}
	if err != nil {
		return nil, err
	}
	return &a, nil
}

func adminAccess(ctx context.Context, q querier, teamID, userID string) (*access, error) {
	a, err := teamAccess(ctx, q, teamID, userID)
	if err != nil {
		return nil, err
	}
	if a.role != store.RoleAdmin {
		return nil, store.Forbidden("admin_required")
	}
	return a, nil
}

func audit(ctx context.Context, q querier, at time.Time, teamID, actorID, action, targetUserID, detail string) error {
	_, err := q.ExecContext(ctx, `
		INSERT INTO audit_events (id, team_id, at, actor_id, action, target_user_id, detail)
		VALUES (?, ?, ?, ?, ?, NULLIF(?, ''), NULLIF(?, ''))`,
		newID(), teamID, ms(at), actorID, action, targetUserID, detail)
	return err
}
