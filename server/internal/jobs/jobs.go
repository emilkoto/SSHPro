// Package jobs runs the server's periodic maintenance: purging expired data
// and taking daily database backups.
package jobs

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"sshpro/server/internal/store"
)

const (
	// TombstoneRetention is how long deletion markers are kept (docs/sync.md §8).
	TombstoneRetention = 90 * 24 * time.Hour
	// BackupInterval is the time between backups.
	BackupInterval = 24 * time.Hour
	// BackupsKept is how many backups are retained.
	BackupsKept = 14

	backupPrefix = "sshpro-"
	backupSuffix = ".db"
	tick         = time.Hour
)

// Runner executes the maintenance jobs.
type Runner struct {
	Store   store.Store
	DataDir string
	Log     *slog.Logger
	Now     func() time.Time
}

// Run does one pass immediately and then one per hour until ctx is done.
func (r *Runner) Run(ctx context.Context) {
	t := time.NewTicker(tick)
	defer t.Stop()
	for {
		r.Once(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// Once purges expired data and takes a backup if the newest one is older
// than BackupInterval.
func (r *Runner) Once(ctx context.Context) {
	now := r.Now()
	cutoff := now.Add(-TombstoneRetention)
	if err := r.Store.Purge(ctx, store.PurgeParams{TombstonesBefore: cutoff, ChangesBefore: cutoff}); err != nil {
		r.Log.Error("purge failed", "error", err.Error())
	}
	if path, err := r.BackupIfDue(ctx); err != nil {
		r.Log.Error("backup failed", "error", err.Error())
	} else if path != "" {
		r.Log.Info("backup written", "path", path)
	}
}

// BackupDir is where backups are written.
func (r *Runner) BackupDir() string { return filepath.Join(r.DataDir, "backups") }

// BackupIfDue writes a backup unless a recent enough one exists, then prunes
// old ones. It returns the path written, or "" when none was due.
func (r *Runner) BackupIfDue(ctx context.Context) (string, error) {
	dir := r.BackupDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	existing, err := listBackups(dir)
	if err != nil {
		return "", err
	}
	now := r.Now().UTC()
	if n := len(existing); n > 0 {
		last, err := time.Parse(backupLayout, existing[n-1])
		if err == nil && now.Sub(last) < BackupInterval {
			return "", nil
		}
	}
	name := now.Format(backupLayout)
	path := filepath.Join(dir, name)
	if err := r.Store.Backup(ctx, path); err != nil {
		_ = os.Remove(path) // never leave a partial file that looks like a backup
		return "", fmt.Errorf("write %s: %w", name, err)
	}
	existing = append(existing, name)
	sort.Strings(existing)
	for len(existing) > BackupsKept {
		if err := os.Remove(filepath.Join(dir, existing[0])); err != nil {
			return path, err
		}
		existing = existing[1:]
	}
	return path, nil
}

// backupLayout sorts lexicographically in time order.
const backupLayout = backupPrefix + "20060102-150405" + backupSuffix

func listBackups(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range entries {
		n := e.Name()
		if e.Type().IsRegular() && strings.HasPrefix(n, backupPrefix) && strings.HasSuffix(n, backupSuffix) {
			names = append(names, n)
		}
	}
	sort.Strings(names)
	return names, nil
}
