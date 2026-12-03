package jobs

import (
	"context"
	"database/sql"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"

	"sshpro/server/internal/store"
	"sshpro/server/internal/store/sqlite"
)

func TestBackupDailyAndRetention(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 3, 1, 3, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	st, err := sqlite.Open(context.Background(), dir, clock)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Something to find in the backup.
	dev := store.NewDevice{ID: "d1", Name: "n", AccessHash: []byte("a"), RefreshHash: []byte("r"),
		AccessExpires: now.Add(time.Hour), RefreshExpires: now.Add(time.Hour)}
	err = st.Register(context.Background(), store.RegisterParams{
		User: store.User{ID: "u1", Email: "a@example.com", AuthHash: []byte("h"), RecoveryAuthHash: []byte("h"),
			KDF:       store.KDF{MemoryKiB: 65536, Iterations: 3, Parallelism: 4, Salt: []byte("0123456789abcdef")},
			PublicKey: []byte("p"), EncPrivateKey: []byte("e"), EncPrivateKeyRecovery: []byte("e")},
		BootstrapOK: true, PersonalTeamID: "t1", WrappedKey: []byte("w"), Device: dev,
	})
	if err != nil {
		t.Fatal(err)
	}

	r := &Runner{Store: st, DataDir: dir, Log: slog.New(slog.NewTextHandler(io.Discard, nil)), Now: clock}
	first, err := r.BackupIfDue(context.Background())
	if err != nil || first == "" {
		t.Fatalf("first backup: %q, %v", first, err)
	}
	if info, err := os.Stat(first); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("backup file mode: %v, %v", info, err)
	}

	// The backup is a complete, standalone database.
	db, err := sql.Open("sqlite", "file:"+first+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	var email string
	if err := db.QueryRow(`SELECT email FROM users`).Scan(&email); err != nil || email != "a@example.com" {
		t.Fatalf("backup content: %q, %v", email, err)
	}
	db.Close()

	// Not due again within a day.
	now = now.Add(23 * time.Hour)
	if p, err := r.BackupIfDue(context.Background()); err != nil || p != "" {
		t.Fatalf("backup taken too soon: %q, %v", p, err)
	}

	// One per day; only the newest 14 are kept.
	for i := 0; i < 20; i++ {
		now = now.Add(24 * time.Hour)
		r.Once(context.Background())
	}
	names, err := listBackups(r.BackupDir())
	if err != nil {
		t.Fatal(err)
	}
	if len(names) != BackupsKept {
		t.Fatalf("kept %d backups, want %d", len(names), BackupsKept)
	}
	if want := now.Format(backupLayout); names[len(names)-1] != want {
		t.Fatalf("newest backup = %s, want %s", names[len(names)-1], want)
	}
	if _, err := os.Stat(first); !os.IsNotExist(err) {
		t.Fatal("oldest backup was not pruned")
	}
	if _, err := os.Stat(filepath.Join(dir, sqlite.FileName)); err != nil {
		t.Fatal("live database missing")
	}
}
