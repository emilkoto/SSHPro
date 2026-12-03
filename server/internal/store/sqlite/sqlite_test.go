package sqlite

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"sshpro/server/internal/store"
)

func TestReopenKeepsDataAndMigrationsAreIdempotent(t *testing.T) {
	ctx := context.Background()
	dir := filepath.Join(t.TempDir(), "data")
	now := time.Now()

	st, err := Open(ctx, dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	err = st.Register(ctx, store.RegisterParams{
		User: store.User{ID: "u1", Email: "a@example.com", AuthHash: []byte("h"), RecoveryAuthHash: []byte("r"),
			KDF:       store.KDF{MemoryKiB: 65536, Iterations: 3, Parallelism: 4, Salt: []byte("0123456789abcdef")},
			PublicKey: []byte("p"), EncPrivateKey: []byte("e"), EncPrivateKeyRecovery: []byte("e")},
		BootstrapOK: true, PersonalTeamID: "t1", WrappedKey: []byte("w"),
		Device: store.NewDevice{ID: "d1", Name: "n", AccessHash: []byte("a"), RefreshHash: []byte("r"),
			AccessExpires: now.Add(time.Hour), RefreshExpires: now.Add(time.Hour)},
	})
	if err != nil {
		t.Fatal(err)
	}
	// The second registration cannot use the bootstrap path.
	err = st.Register(ctx, store.RegisterParams{User: store.User{ID: "u2", Email: "b@example.com"}, BootstrapOK: true, PersonalTeamID: "t2"})
	if se, ok := err.(*store.Error); !ok || se.Code != "invalid_invite" {
		t.Fatalf("second bootstrap: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	st, err = Open(ctx, dir, nil)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer st.Close()
	u, err := st.UserByEmail(ctx, "a@example.com")
	if err != nil || !u.IsServerAdmin {
		t.Fatalf("user after reopen: %+v, %v", u, err)
	}
	var fk, versions int
	var mode string
	if err := st.w.QueryRowContext(ctx, `PRAGMA foreign_keys`).Scan(&fk); err != nil || fk != 1 {
		t.Fatalf("writer foreign_keys = %d, %v", fk, err)
	}
	if err := st.r.QueryRowContext(ctx, `PRAGMA foreign_keys`).Scan(&fk); err != nil || fk != 1 {
		t.Fatalf("reader foreign_keys = %d, %v", fk, err)
	}
	if err := st.r.QueryRowContext(ctx, `PRAGMA journal_mode`).Scan(&mode); err != nil || mode != "wal" {
		t.Fatalf("journal_mode = %q, %v", mode, err)
	}
	if err := st.r.QueryRowContext(ctx, `SELECT COUNT(*) FROM schema_migrations`).Scan(&versions); err != nil || versions != 2 {
		t.Fatalf("schema_migrations rows = %d, %v", versions, err)
	}
	if info, err := os.Stat(filepath.Join(dir, FileName)); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("database file mode: %v, %v", info, err)
	}
	if info, err := os.Stat(dir); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("data dir mode: %v, %v", info, err)
	}
}
