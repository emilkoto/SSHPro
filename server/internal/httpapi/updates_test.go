package httpapi

import (
	"bytes"
	"crypto/tls"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const testManifest = `{
  "version": "0.2.0",
  "notes": "Texto libre",
  "pub_date": "2026-12-04T10:00:00Z",
  "platforms": {
    "darwin-aarch64": { "file": "SSHPro_0.2.0_aarch64.app.tar.gz", "signature": "sig-mac" },
    "windows-x86_64": { "file": "SSHPro_0.2.0_x64-setup.exe", "signature": "sig-win" }
  }
}`

// updatesEnv is an env whose updates directory holds the given files.
func updatesEnv(t *testing.T, files map[string]string, tweak ...func(*Deps)) (*env, string) {
	t.Helper()
	dir := t.TempDir()
	for name, content := range files {
		writeFile(t, filepath.Join(dir, name), content)
	}
	tweak = append([]func(*Deps){func(d *Deps) { d.UpdatesDir = dir }}, tweak...)
	return newEnv(t, tweak...), dir
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestUpdatesWithoutDirectory(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "nope")
	for name, dir := range map[string]string{"unset": "", "missing": missing} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t, func(d *Deps) { d.UpdatesDir = dir })
			if r := e.do("GET", "/v1/updates/darwin/aarch64", "", nil).want(204); len(r.body) != 0 {
				t.Fatalf("204 with a body: %s", r.body)
			}
			e.do("GET", "/v1/updates/files/SSHPro_0.2.0_x64-setup.exe", "", nil).wantErr(404, "not_found")
			if strings.Contains(e.logs.String(), "manifest unusable") {
				t.Fatalf("a missing manifest is not a problem to log: %s", e.logs.String())
			}
		})
	}
}

func TestUpdateCheck(t *testing.T) {
	e, dir := updatesEnv(t, map[string]string{
		"manifest.json":              testManifest,
		"SSHPro_0.2.0_x64-setup.exe": "installer",
	})

	// No token is needed; query parameters are ignored.
	got := e.do("GET", "/v1/updates/windows/x86_64?current_version=0.1.0&x=y", "", nil).want(200).obj()
	want := J{
		"version": "0.2.0", "signature": "sig-win", "notes": "Texto libre", "pub_date": "2026-12-04T10:00:00Z",
		"url": "http://example.com/v1/updates/files/SSHPro_0.2.0_x64-setup.exe",
	}
	if len(got) != len(want) {
		t.Fatalf("response = %v, want %v", got, want)
	}
	for k, v := range want {
		if got[k] != v {
			t.Fatalf("%s = %v, want %v", k, got[k], v)
		}
	}

	// Not in the manifest.
	e.do("GET", "/v1/updates/linux/x86_64", "", nil).want(204)
	e.do("GET", "/v1/updates/windows/aarch64", "", nil).want(204)
	// In the manifest, but its file has not been copied yet.
	e.do("GET", "/v1/updates/darwin/aarch64", "", nil).want(204)
	writeFile(t, filepath.Join(dir, "SSHPro_0.2.0_aarch64.app.tar.gz"), "bundle")
	if sig := e.do("GET", "/v1/updates/darwin/aarch64", "", nil).want(200).obj()["signature"]; sig != "sig-mac" {
		t.Fatalf("signature = %v", sig)
	}
	// A directory with the artifact's name is not an artifact.
	if err := os.Remove(filepath.Join(dir, "SSHPro_0.2.0_x64-setup.exe")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "SSHPro_0.2.0_x64-setup.exe"), 0o755); err != nil {
		t.Fatal(err)
	}
	e.do("GET", "/v1/updates/windows/x86_64", "", nil).want(204)
	e.do("GET", "/v1/updates/files/SSHPro_0.2.0_x64-setup.exe", "", nil).wantErr(404, "not_found")

	e.do("POST", "/v1/updates/windows/x86_64", "", nil).want(405)
}

func TestUpdateCheckOptionalFields(t *testing.T) {
	e, _ := updatesEnv(t, map[string]string{
		"manifest.json":      `{"version":"1.0.0","platforms":{"linux-x86_64":{"file":"app image.AppImage","signature":"s"}}}`,
		"app image.AppImage": "x",
	})
	got := e.do("GET", "/v1/updates/linux/x86_64", "", nil).want(200).obj()
	if _, ok := got["notes"]; ok {
		t.Fatalf("empty notes must be omitted: %v", got)
	}
	if _, ok := got["pub_date"]; ok {
		t.Fatalf("empty pub_date must be omitted (the updater rejects \"\"): %v", got)
	}
	if got["url"] != "http://example.com/v1/updates/files/app%20image.AppImage" {
		t.Fatalf("url = %v", got["url"])
	}
	if body := e.do("GET", "/v1/updates/files/app%20image.AppImage", "", nil).want(200).body; string(body) != "x" {
		t.Fatalf("body = %q", body)
	}
}

func TestUpdateURLScheme(t *testing.T) {
	files := map[string]string{"manifest.json": testManifest, "SSHPro_0.2.0_x64-setup.exe": "installer"}
	const path = "/v1/updates/windows/x86_64"
	const suffix = "/v1/updates/files/SSHPro_0.2.0_x64-setup.exe"
	urlOf := func(e *env, mod func(*http.Request)) string {
		t.Helper()
		req := httptest.NewRequest("GET", path, nil)
		req.RemoteAddr = e.remote
		req.Host = "sshpro.example.internal:8443"
		mod(req)
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		return str((&resp{t: t, code: rec.Code, hdr: rec.Header(), body: rec.Body.Bytes()}).want(200).obj()["url"])
	}
	proto := func(values ...string) func(*http.Request) {
		return func(r *http.Request) { r.Header["X-Forwarded-Proto"] = values }
	}
	const host = "://sshpro.example.internal:8443"

	plain, _ := updatesEnv(t, files)
	trusting, _ := updatesEnv(t, files, func(d *Deps) { d.TrustProxy = true })
	cases := []struct {
		name string
		e    *env
		mod  func(*http.Request)
		want string
	}{
		{"plain http", plain, func(*http.Request) {}, "http"},
		{"own tls", plain, func(r *http.Request) { r.TLS = &tls.ConnectionState{} }, "https"},
		{"untrusted header", plain, proto("https"), "http"},
		{"trusted header", trusting, proto("https"), "https"},
		{"trusted header, case", trusting, proto("HTTPS"), "https"},
		{"trusted header says http", trusting, proto("http"), "http"},
		{"trusted proxy without header", trusting, func(*http.Request) {}, "http"},
		// Only what the proxy itself appended counts, as with X-Forwarded-For.
		{"trusted header, client value first", trusting, proto("https", "http"), "http"},
		{"trusted header, list", trusting, proto("http, https"), "https"},
		{"own tls beats header", trusting, func(r *http.Request) {
			r.TLS = &tls.ConnectionState{}
			r.Header.Set("X-Forwarded-Proto", "http")
		}, "https"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got, want := urlOf(c.e, c.mod), c.want+host+suffix; got != want {
				t.Fatalf("url = %q, want %q", got, want)
			}
		})
	}
}

func TestUpdateDownload(t *testing.T) {
	content := string(rb(4096))
	e, dir := updatesEnv(t, map[string]string{
		"manifest.json":              testManifest,
		"SSHPro_0.2.0_x64-setup.exe": content,
		"unlisted.bin":               "not in the manifest",
		".hidden":                    "hidden",
	})
	const path = "/v1/updates/files/SSHPro_0.2.0_x64-setup.exe"

	r := e.do("GET", path, "", nil).want(200)
	if string(r.body) != content {
		t.Fatalf("body differs (%d bytes)", len(r.body))
	}
	if ct := r.hdr.Get("Content-Type"); ct != "application/octet-stream" {
		t.Fatalf("Content-Type = %q", ct)
	}
	if cl := r.hdr.Get("Content-Length"); cl != "4096" {
		t.Fatalf("Content-Length = %q", cl)
	}
	if r.hdr.Get("Accept-Ranges") != "bytes" || r.hdr.Get("Last-Modified") == "" {
		t.Fatalf("headers = %v", r.hdr)
	}

	r = e.doHdr("GET", path, "", nil, map[string]string{"Range": "bytes=100-199"}).want(206)
	if string(r.body) != content[100:200] {
		t.Fatalf("range body differs (%d bytes)", len(r.body))
	}
	if cr := r.hdr.Get("Content-Range"); cr != "bytes 100-199/4096" {
		t.Fatalf("Content-Range = %q", cr)
	}
	if cl := r.hdr.Get("Content-Length"); cl != "100" {
		t.Fatalf("range Content-Length = %q", cl)
	}
	r = e.doHdr("GET", path, "", nil, map[string]string{"Range": "bytes=4000-"}).want(206)
	if string(r.body) != content[4000:] {
		t.Fatalf("open range body differs (%d bytes)", len(r.body))
	}
	e.doHdr("GET", path, "", nil, map[string]string{"Range": "bytes=9000-"}).want(416)

	if r := e.do("HEAD", path, "", nil).want(200); len(r.body) != 0 || r.hdr.Get("Content-Length") != "4096" {
		t.Fatalf("HEAD: %d body bytes, headers %v", len(r.body), r.hdr)
	}

	// A file outside the directory that only traversal could reach.
	writeFile(t, filepath.Join(filepath.Dir(dir), "secret.txt"), "secret")
	for _, p := range []string{
		"/v1/updates/files/unlisted.bin",
		"/v1/updates/files/manifest.json",
		"/v1/updates/files/MANIFEST.JSON",
		"/v1/updates/files/.hidden",
		"/v1/updates/files/%2e%2e",
		"/v1/updates/files/..%2fsecret.txt",
		"/v1/updates/files/%2e%2e%2fsecret.txt",
		"/v1/updates/files/..%5csecret.txt",
		"/v1/updates/files/x%2f..%2f..%2fsecret.txt",
		"/v1/updates/files/SSHPro_0.2.0_x64-setup.exe%00",
		"/v1/updates/files/SSHPro_0.2.0_x64-setup.exe/",
		"/v1/updates/files/sub/SSHPro_0.2.0_x64-setup.exe",
		"/v1/updates/files/" + strings.Repeat("a", 300),
		"/v1/updates/files/",
		"/v1/updates/files",
	} {
		r := e.do("GET", p, "", nil)
		if r.code != 404 || bytes.Contains(r.body, []byte("secret")) || bytes.Contains(r.body, []byte("hidden")) {
			t.Fatalf("GET %s = %d %q, want 404", p, r.code, r.body)
		}
	}
	// Literal dot-dot segments never reach the handler: the mux redirects
	// to the cleaned path.
	for _, p := range []string{"/v1/updates/files/..", "/v1/updates/files/../secret.txt", "/v1/updates/files/../../secret.txt"} {
		if r := e.do("GET", p, "", nil); r.code != 301 {
			t.Fatalf("GET %s = %d %q, want a redirect", p, r.code, r.body)
		}
	}
}

// A manifest that names something outside the directory is refused whole.
func TestUpdateManifestValidation(t *testing.T) {
	entry := func(file, sig string) string {
		return `{"version":"1.0.0","platforms":{"linux-x86_64":{"file":` + strconv.Quote(file) + `,"signature":` + strconv.Quote(sig) + `}}}`
	}
	bad := map[string]string{
		"not json":          `{"version": "1.0.0",`,
		"wrong type":        `{"version": 1, "platforms": {}}`,
		"array":             `[]`,
		"empty":             ``,
		"no version":        `{"platforms":{"linux-x86_64":{"file":"a.bin","signature":"s"}}}`,
		"blank version":     `{"version":"  ","platforms":{"linux-x86_64":{"file":"a.bin","signature":"s"}}}`,
		"bad pub_date":      `{"version":"1.0.0","pub_date":"ayer","platforms":{"linux-x86_64":{"file":"a.bin","signature":"s"}}}`,
		"no signature":      entry("a.bin", ""),
		"no file":           entry("", "s"),
		"parent":            entry("../a.bin", "s"),
		"absolute":          entry("/etc/passwd", "s"),
		"subdirectory":      entry("sub/a.bin", "s"),
		"backslash":         entry(`sub\a.bin`, "s"),
		"hidden":            entry(".a.bin", "s"),
		"dot dot inside":    entry("a..bin", "s"),
		"the manifest":      entry("manifest.json", "s"),
		"control character": entry("a\n.bin", "s"),
		"one bad of two": `{"version":"1.0.0","platforms":{"linux-x86_64":{"file":"a.bin","signature":"s"},` +
			`"windows-x86_64":{"file":"../a.bin","signature":"s"}}}`,
	}
	for name, manifest := range bad {
		t.Run(name, func(t *testing.T) {
			e, dir := updatesEnv(t, map[string]string{"manifest.json": manifest, "a.bin": "artifact"})
			writeFile(t, filepath.Join(filepath.Dir(dir), "a.bin"), "outside")
			e.do("GET", "/v1/updates/linux/x86_64", "", nil).want(204)
			e.do("GET", "/v1/updates/files/a.bin", "", nil).wantErr(404, "not_found")
			if n := strings.Count(e.logs.String(), "update manifest unusable"); n != 1 {
				t.Fatalf("logged %d times, want once: %s", n, e.logs.String())
			}
		})
	}
}

// Publishing and fixing a release needs no restart, and a broken manifest is
// reported once per version of the file.
func TestUpdateManifestReload(t *testing.T) {
	e, dir := updatesEnv(t, nil)
	manifest := filepath.Join(dir, "manifest.json")
	check := func(want int) *resp {
		t.Helper()
		return e.do("GET", "/v1/updates/windows/x86_64", "", nil).want(want)
	}
	warnings := func() int { return strings.Count(e.logs.String(), "update manifest unusable") }
	// Distinct mtimes even on file systems with coarse timestamps.
	stamp := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	publish := func(content string) {
		t.Helper()
		writeFile(t, manifest, content)
		stamp = stamp.Add(time.Minute)
		if err := os.Chtimes(manifest, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}

	check(204)
	writeFile(t, filepath.Join(dir, "SSHPro_0.2.0_x64-setup.exe"), "installer")
	check(204)

	publish(`{"version": "0.2.0", "platforms": `)
	for range 5 {
		check(204)
	}
	if n := warnings(); n != 1 {
		t.Fatalf("logged %d times, want once: %s", n, e.logs.String())
	}

	publish(testManifest)
	for range 3 {
		if v := check(200).obj()["version"]; v != "0.2.0" {
			t.Fatalf("version = %v", v)
		}
	}
	if n := strings.Count(e.logs.String(), "update manifest loaded"); n != 1 {
		t.Fatalf("loaded %d times, want once (cached)", n)
	}

	writeFile(t, filepath.Join(dir, "SSHPro_0.3.0_x64-setup.exe"), "installer 3")
	publish(strings.ReplaceAll(testManifest, "0.2.0", "0.3.0"))
	got := check(200).obj()
	if got["version"] != "0.3.0" || !strings.HasSuffix(str(got["url"]), "/SSHPro_0.3.0_x64-setup.exe") {
		t.Fatalf("after republishing: %v", got)
	}
	// The previous artifact is no longer referenced, so no longer served.
	e.do("GET", "/v1/updates/files/SSHPro_0.2.0_x64-setup.exe", "", nil).wantErr(404, "not_found")
	e.do("GET", "/v1/updates/files/SSHPro_0.3.0_x64-setup.exe", "", nil).want(200)

	// Broken again: a new warning, once.
	publish(`nope`)
	check(204)
	check(204)
	if n := warnings(); n != 2 {
		t.Fatalf("logged %d times, want twice: %s", n, e.logs.String())
	}

	if err := os.Remove(manifest); err != nil {
		t.Fatal(err)
	}
	check(204)
	e.do("GET", "/v1/updates/files/SSHPro_0.3.0_x64-setup.exe", "", nil).wantErr(404, "not_found")
	if n := warnings(); n != 2 {
		t.Fatalf("removing the manifest logged a warning: %s", e.logs.String())
	}
}

func TestUpdatesRateLimit(t *testing.T) {
	e, _ := updatesEnv(t, map[string]string{"manifest.json": testManifest, "SSHPro_0.2.0_x64-setup.exe": "installer"},
		func(d *Deps) { d.Limits.Updates = Rate{Burst: 2, Every: time.Minute} })
	e.do("GET", "/v1/updates/windows/x86_64", "", nil).want(200)
	e.do("GET", "/v1/updates/files/SSHPro_0.2.0_x64-setup.exe", "", nil).want(200)
	if r := e.do("GET", "/v1/updates/windows/x86_64", "", nil).wantErr(429, "rate_limited"); r.hdr.Get("Retry-After") == "" {
		t.Fatal("429 without Retry-After")
	}
	e.do("GET", "/v1/updates/files/SSHPro_0.2.0_x64-setup.exe", "", nil).wantErr(429, "rate_limited")
	e.remote = "192.0.2.99:40000"
	e.do("GET", "/v1/updates/windows/x86_64", "", nil).want(200)
}

// A download that is slower than the server's WriteTimeout (and ReadTimeout)
// still completes, and the connection stays usable afterwards.
func TestUpdateDownloadOutlivesWriteTimeout(t *testing.T) {
	const size = 64 << 20 // far more than the loopback socket buffers hold
	e, dir := updatesEnv(t, map[string]string{
		"manifest.json": `{"version":"1.0.0","platforms":{"linux-x86_64":{"file":"big.bin","signature":"s"}}}`,
	})
	f, err := os.Create(filepath.Join(dir, "big.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(size); err != nil { // sparse
		t.Fatal(err)
	}
	f.Close()

	const timeout = 300 * time.Millisecond
	srv := httptest.NewUnstartedServer(e.h)
	srv.Config.ReadTimeout, srv.Config.WriteTimeout = timeout, timeout
	srv.Start()
	defer srv.Close()

	get := func(path string) int64 {
		t.Helper()
		res, err := srv.Client().Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("GET %s = %d", path, res.StatusCode)
		}
		// Read a little, then stall past the timeouts with the server
		// blocked mid-response.
		if _, err := io.ReadFull(res.Body, make([]byte, 1024)); err != nil {
			t.Fatalf("GET %s: first bytes: %v", path, err)
		}
		time.Sleep(3 * timeout)
		n, err := io.Copy(io.Discard, res.Body)
		if err != nil {
			t.Fatalf("GET %s: cut after %d bytes: %v", path, n+1024, err)
		}
		return n + 1024
	}
	if n := get("/v1/updates/files/big.bin"); n != size {
		t.Fatalf("downloaded %d bytes, want %d", n, size)
	}
	// Same keep-alive connection, after its deadlines were moved.
	if n := get("/v1/updates/files/big.bin"); n != size {
		t.Fatalf("second download: %d bytes, want %d", n, size)
	}
	res, err := srv.Client().Get(srv.URL + "/v1/updates/linux/x86_64")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("check after downloads = %d", res.StatusCode)
	}
}
