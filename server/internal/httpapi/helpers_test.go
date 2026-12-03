package httpapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"sshpro/server/internal/store/sqlite"
)

const testBootstrapToken = "bootstrap-token-for-tests"

// J is a decoded JSON object.
type J = map[string]any

type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// env is a server on a temp-dir SQLite database with a controllable clock.
type env struct {
	t      *testing.T
	h      http.Handler
	st     *sqlite.Store
	clock  *fakeClock
	dir    string
	pepper []byte
	logs   *syncBuffer
	remote string // RemoteAddr of the requests
}

// newEnv builds a server. Rate limits are effectively off unless tweak
// changes them.
func newEnv(t *testing.T, tweak ...func(*Deps)) *env {
	t.Helper()
	e := &env{
		t: t, dir: t.TempDir(), pepper: rb(32), logs: &syncBuffer{}, remote: "192.0.2.10:40000",
		clock: &fakeClock{t: time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)},
	}
	st, err := sqlite.Open(context.Background(), e.dir, e.clock.Now)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	e.st = st

	lim := DefaultLimits()
	open := Rate{Burst: 1_000_000, Every: time.Millisecond}
	lim.Prelogin, lim.Login, lim.Recover, lim.Register = RatePair{open, open}, RatePair{open, open}, RatePair{open, open}, open
	d := Deps{
		Log: slog.New(slog.NewJSONHandler(e.logs, &slog.HandlerOptions{Level: slog.LevelDebug})), Version: "test",
		Store: st, Pepper: e.pepper, BootstrapToken: testBootstrapToken, Now: e.clock.Now, Limits: &lim,
	}
	for _, f := range tweak {
		f(&d)
	}
	e.h = NewRouter(d)
	return e
}

type resp struct {
	t    *testing.T
	code int
	hdr  http.Header
	body []byte
}

func (r *resp) obj() J {
	r.t.Helper()
	var v J
	if err := json.Unmarshal(r.body, &v); err != nil {
		r.t.Fatalf("response is not a JSON object: %v: %s", err, r.body)
	}
	return v
}

func (r *resp) arr() []any {
	r.t.Helper()
	var v []any
	if err := json.Unmarshal(r.body, &v); err != nil {
		r.t.Fatalf("response is not a JSON array: %v: %s", err, r.body)
	}
	if v == nil {
		r.t.Fatalf("response is null, want an array")
	}
	return v
}

// want asserts the status code and returns r for chaining.
func (r *resp) want(code int) *resp {
	r.t.Helper()
	if r.code != code {
		r.t.Fatalf("status = %d, want %d; body: %s", r.code, code, r.body)
	}
	return r
}

// wantErr asserts an error response with the given status and code.
func (r *resp) wantErr(status int, code string) *resp {
	r.t.Helper()
	r.want(status)
	o := r.obj()
	if str(o["code"]) != code || str(o["message"]) == "" {
		r.t.Fatalf("error body = %s, want code %q and a message", r.body, code)
	}
	return r
}

// do sends a request. body may be nil, a []byte/string (sent raw) or any
// JSON-marshalable value.
func (e *env) do(method, path, token string, body any) *resp {
	e.t.Helper()
	return e.doHdr(method, path, token, body, nil)
}

func (e *env) doHdr(method, path, token string, body any, hdr map[string]string) *resp {
	e.t.Helper()
	var rd io.Reader
	switch b := body.(type) {
	case nil:
	case []byte:
		rd = bytes.NewReader(b)
	case string:
		rd = strings.NewReader(b)
	default:
		raw, err := json.Marshal(b)
		if err != nil {
			e.t.Fatalf("marshal: %v", err)
		}
		rd = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, path, rd)
	req.RemoteAddr = e.remote
	if rd != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return &resp{t: e.t, code: rec.Code, hdr: rec.Header(), body: rec.Body.Bytes()}
}

func rb(n int) []byte {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return b
}

func e64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func d64(t *testing.T, v any) []byte {
	t.Helper()
	b, err := base64.RawURLEncoding.DecodeString(str(v))
	if err != nil {
		t.Fatalf("not base64url: %v", v)
	}
	return b
}

func str(v any) string { s, _ := v.(string); return s }

func num(v any) int64 { f, _ := v.(float64); return int64(f) }

func newUUID() string { return uuid.NewString() }

func kdfBody(salt []byte) J {
	return J{"algorithm": "argon2id", "memory_kib": 65536, "iterations": 3, "parallelism": 4, "salt": e64(salt)}
}

// user is a test account with everything a client would keep.
type user struct {
	id, email    string
	authKey      []byte
	recoveryKey  []byte
	salt         []byte
	pub          []byte
	encPriv      []byte
	encPrivRec   []byte
	personalTeam string
	personalKey  []byte
	access       string
	refresh      string
	deviceID     string
}

func newUserData(email string) *user {
	return &user{
		id: newUUID(), email: email, authKey: rb(32), recoveryKey: rb(32), salt: rb(16), pub: rb(32),
		encPriv: rb(301), encPrivRec: rb(301), personalTeam: newUUID(), personalKey: rb(80),
	}
}

func (u *user) registerBody(token string) J {
	return J{
		"invite_token": token, "user_id": u.id, "email": u.email,
		"auth_key": e64(u.authKey), "kdf": kdfBody(u.salt), "public_key": e64(u.pub),
		"enc_private_key": e64(u.encPriv), "enc_private_key_recovery": e64(u.encPrivRec),
		"recovery_auth_key": e64(u.recoveryKey),
		"personal_team":     J{"id": u.personalTeam, "wrapped_key": e64(u.personalKey)},
		"device_name":       "test device",
	}
}

// adopt stores the tokens of a Session response in u.
func (u *user) adopt(sess J) {
	tokens, _ := sess["tokens"].(J)
	u.access, u.refresh, u.deviceID = str(tokens["access_token"]), str(tokens["refresh_token"]), str(sess["device_id"])
}

// bootstrap registers the first user (the server admin).
func (e *env) bootstrap() *user {
	e.t.Helper()
	u := newUserData("admin@example.com")
	u.adopt(e.do("POST", "/v1/auth/register", "", u.registerBody(testBootstrapToken)).want(201).obj())
	return u
}

// invite creates an invite and returns its token.
func (e *env) invite(admin *user, email string) string {
	e.t.Helper()
	return str(e.do("POST", "/v1/admin/invites", admin.access, J{"email": email}).want(201).obj()["token"])
}

// join registers a new invited user.
func (e *env) join(admin *user, email string) *user {
	e.t.Helper()
	u := newUserData(email)
	u.adopt(e.do("POST", "/v1/auth/register", "", u.registerBody(e.invite(admin, email))).want(201).obj())
	return u
}

// login signs u in on a new device and returns the Session response.
func (e *env) login(u *user) J {
	e.t.Helper()
	return e.do("POST", "/v1/auth/login", "", J{"email": u.email, "auth_key": e64(u.authKey), "device_name": "second device"}).want(200).obj()
}

// team creates a shared team owned by owner and adds the given members.
func (e *env) team(owner *user, members map[*user]string) string {
	e.t.Helper()
	id := newUUID()
	e.do("POST", "/v1/teams", owner.access, J{"id": id, "wrapped_key": e64(rb(80))}).want(201)
	for m, role := range members {
		e.do("POST", "/v1/teams/"+id+"/members", owner.access,
			J{"user_id": m.id, "role": role, "key_version": 1, "wrapped_key": e64(rb(80))}).want(201)
	}
	return id
}

func change(id string, baseRev, keyVersion int64, blob []byte) J {
	return J{"change_id": newUUID(), "id": id, "base_rev": baseRev, "key_version": keyVersion, "deleted": blob == nil, "blob": e64(blob)}
}

// push sends changes and returns the results.
func (e *env) push(u *user, team string, changes ...J) []J {
	e.t.Helper()
	res := e.do("POST", "/v1/teams/"+team+"/changes", u.access, J{"changes": changes}).want(200).obj()
	raw, _ := res["results"].([]any)
	if len(raw) != len(changes) {
		e.t.Fatalf("got %d results for %d changes", len(raw), len(changes))
	}
	out := make([]J, len(raw))
	for i, r := range raw {
		out[i] = r.(J)
		if out[i]["change_id"] != changes[i]["change_id"] {
			e.t.Fatalf("result %d is for change %v, want %v", i, out[i]["change_id"], changes[i]["change_id"])
		}
	}
	return out
}

// pull fetches one page of changes.
func (e *env) pull(u *user, team, query string) (items []J, next int64, more bool) {
	e.t.Helper()
	res := e.do("GET", "/v1/teams/"+team+"/changes?"+query, u.access, nil).want(200).obj()
	raw, ok := res["items"].([]any)
	if !ok {
		e.t.Fatalf("items is not an array: %v", res)
	}
	for _, it := range raw {
		items = append(items, it.(J))
	}
	return items, num(res["next_cursor"]), res["has_more"].(bool)
}

// me returns the caller's membership of a team, or nil.
func (e *env) membership(u *user, team string) J {
	e.t.Helper()
	teams, _ := e.do("GET", "/v1/me", u.access, nil).want(200).obj()["teams"].([]any)
	for _, m := range teams {
		if m.(J)["team_id"] == team {
			return m.(J)
		}
	}
	return nil
}
