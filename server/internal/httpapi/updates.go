package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// App updates. The server is only a file host for the desktop app's updater:
// the admin drops a manifest.json and the artifacts it names into one
// directory, and the app verifies every artifact against a public key it
// embeds. Nothing here is trusted by the client, so the routes need no
// authentication and the server never sees the signing key.

const (
	updateManifestName = "manifest.json"
	// maxUpdateManifest caps the manifest size; a real one is a few KB.
	maxUpdateManifest = 1 << 20
	maxUpdateFileName = 255
	// updateStallTimeout is how long one chunk of a download may take to be
	// written. It replaces the server-wide WriteTimeout, which is a deadline
	// for the whole response and would cut installers on slow links.
	updateStallTimeout = 60 * time.Second
)

var errUpdateNotFound = &apiError{status: http.StatusNotFound, code: "not_found", message: "not found"}

// updateManifest is manifest.json as the admin writes it.
type updateManifest struct {
	Version   string                    `json:"version"`
	Notes     string                    `json:"notes"`
	PubDate   string                    `json:"pub_date"`
	Platforms map[string]updatePlatform `json:"platforms"`
}

type updatePlatform struct {
	File      string `json:"file"`
	Signature string `json:"signature"`
}

// updateResponse is what Tauri's updater expects from a dynamic server.
type updateResponse struct {
	Version   string `json:"version"`
	URL       string `json:"url"`
	Signature string `json:"signature"`
	Notes     string `json:"notes,omitempty"`
	PubDate   string `json:"pub_date,omitempty"`
}

// validUpdateFileName reports whether name is safe to serve from the updates
// directory: one plain path element that is not hidden and not the manifest.
func validUpdateFileName(name string) bool {
	if name == "" || len(name) > maxUpdateFileName || name[0] == '.' {
		return false
	}
	if strings.ContainsAny(name, `/\`) || strings.Contains(name, "..") {
		return false
	}
	for _, c := range name {
		if c < 0x20 || c == 0x7f {
			return false
		}
	}
	// Case-insensitive: the directory may live on such a file system.
	return !strings.EqualFold(name, updateManifestName)
}

func (m *updateManifest) validate() error {
	if strings.TrimSpace(m.Version) == "" {
		return errors.New("version is empty")
	}
	if m.PubDate != "" {
		if _, err := time.Parse(time.RFC3339, m.PubDate); err != nil {
			return errors.New("pub_date is not RFC 3339")
		}
	}
	for key, p := range m.Platforms {
		if key == "" {
			return errors.New("platforms has an empty key")
		}
		if !validUpdateFileName(p.File) {
			return fmt.Errorf("platforms[%q].file is not a plain file name", key)
		}
		if strings.TrimSpace(p.Signature) == "" {
			return fmt.Errorf("platforms[%q].signature is empty", key)
		}
	}
	return nil
}

// updateSource reads the manifest from the updates directory. The parsed
// manifest is cached until the file's mtime or size changes, so publishing a
// release needs no restart and a broken manifest is logged once, not on
// every check.
type updateSource struct {
	dir string
	log *slog.Logger

	mu      sync.Mutex
	loaded  bool
	modTime time.Time
	size    int64
	man     *updateManifest // nil when the cached file is invalid
	lastErr string          // last problem logged
}

// manifest returns the current valid manifest, or nil when there is none.
func (u *updateSource) manifest() *updateManifest {
	if u.dir == "" {
		return nil
	}
	path := filepath.Join(u.dir, updateManifestName)
	fi, err := os.Stat(path)

	u.mu.Lock()
	defer u.mu.Unlock()
	if err != nil {
		u.loaded, u.man = false, nil
		if errors.Is(err, fs.ErrNotExist) {
			u.lastErr = ""
		} else {
			u.problem(err)
		}
		return nil
	}
	if u.loaded && fi.ModTime().Equal(u.modTime) && fi.Size() == u.size {
		return u.man
	}
	man, err := readUpdateManifest(path)
	if err != nil {
		// A file caught halfway through being copied also lands here; the
		// finished copy has another mtime or size and is read again.
		u.problem(err)
		man = nil
	} else {
		u.lastErr = ""
		u.log.Info("update manifest loaded", "version", man.Version, "platforms", len(man.Platforms))
	}
	u.loaded, u.modTime, u.size, u.man = true, fi.ModTime(), fi.Size(), man
	return man
}

// problem logs err unless it is the one logged last. Callers hold u.mu.
func (u *updateSource) problem(err error) {
	if msg := err.Error(); msg != u.lastErr {
		u.lastErr = msg
		u.log.Warn("update manifest unusable; update checks answer 204", "error", msg)
	}
}

func readUpdateManifest(path string) (*updateManifest, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxUpdateManifest+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > maxUpdateManifest {
		return nil, errors.New("manifest.json is too large")
	}
	var m updateManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("manifest.json is not valid JSON: %w", err)
	}
	if err := m.validate(); err != nil {
		return nil, fmt.Errorf("manifest.json: %w", err)
	}
	return &m, nil
}

// open opens an artifact; name must already be validated.
func (u *updateSource) open(name string) (*os.File, fs.FileInfo, error) {
	f, err := os.Open(filepath.Join(u.dir, name))
	if err != nil {
		return nil, nil, err
	}
	fi, err := f.Stat()
	if err == nil && !fi.Mode().IsRegular() {
		err = errors.New("not a regular file")
	}
	if err != nil {
		f.Close()
		return nil, nil, err
	}
	return f, fi, nil
}

// checkUpdate answers the updater: 204 when there is nothing to offer for
// the platform, else the release. The app compares versions itself.
func (a *api) checkUpdate(w http.ResponseWriter, r *http.Request) error {
	if err := a.limitIP(r, "updates", a.lim.Updates); err != nil {
		return err
	}
	man := a.updates.manifest()
	if man == nil {
		w.WriteHeader(http.StatusNoContent)
		return nil
	}
	p, ok := man.Platforms[r.PathValue("target")+"-"+r.PathValue("arch")]
	if !ok {
		w.WriteHeader(http.StatusNoContent)
		return nil
	}
	f, _, err := a.updates.open(p.File)
	if err != nil {
		// Published manifest first, artifact still copying: not an error.
		w.WriteHeader(http.StatusNoContent)
		return nil
	}
	f.Close()
	writeJSON(w, http.StatusOK, updateResponse{
		Version:   man.Version,
		URL:       a.requestScheme(r) + "://" + r.Host + "/v1/updates/files/" + url.PathEscape(p.File),
		Signature: p.Signature,
		Notes:     man.Notes,
		PubDate:   man.PubDate,
	})
	return nil
}

// downloadUpdate serves one artifact named by the current manifest.
func (a *api) downloadUpdate(w http.ResponseWriter, r *http.Request) error {
	if err := a.limitIP(r, "updates", a.lim.Updates); err != nil {
		return err
	}
	name := r.PathValue("name")
	if !validUpdateFileName(name) {
		return errUpdateNotFound
	}
	man := a.updates.manifest()
	if man == nil {
		return errUpdateNotFound
	}
	listed := false
	for _, p := range man.Platforms {
		if p.File == name {
			listed = true
			break
		}
	}
	if !listed {
		return errUpdateNotFound
	}
	f, fi, err := a.updates.open(name)
	if err != nil {
		return errUpdateNotFound
	}
	defer f.Close()

	w.Header().Set("Content-Type", "application/octet-stream")
	http.ServeContent(&stallWriter{ResponseWriter: w, rc: http.NewResponseController(w)}, r, "", fi.ModTime(), f)
	return nil
}

// stallWriter moves the connection's write deadline forward before every
// chunk, so a download can take as long as it needs while it makes progress
// and a stalled client is still dropped.
type stallWriter struct {
	http.ResponseWriter
	rc *http.ResponseController
}

func (s *stallWriter) Write(b []byte) (int, error) {
	// Not supported by every ResponseWriter (e.g. test recorders); then the
	// server-wide timeout simply stays in force.
	_ = s.rc.SetWriteDeadline(time.Now().Add(updateStallTimeout))
	return s.ResponseWriter.Write(b)
}

func (s *stallWriter) Unwrap() http.ResponseWriter { return s.ResponseWriter }

// requestScheme is the scheme the client used. X-Forwarded-Proto is only
// honoured behind a declared trusted proxy, and then its last value: the one
// that proxy set.
func (a *api) requestScheme(r *http.Request) string {
	if r.TLS != nil {
		return "https"
	}
	if a.trustProxy {
		if v := r.Header.Values("X-Forwarded-Proto"); len(v) > 0 {
			parts := strings.Split(v[len(v)-1], ",")
			if strings.EqualFold(strings.TrimSpace(parts[len(parts)-1]), "https") {
				return "https"
			}
		}
	}
	return "http"
}
