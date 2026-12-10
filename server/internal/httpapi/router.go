// Package httpapi implements the HTTP API described in api/openapi.yaml.
package httpapi

import (
	"crypto/hmac"
	"crypto/sha256"
	"fmt"
	"log/slog"
	"net/http"
	"runtime/debug"
	"strings"
	"time"

	"sshpro/server/internal/store"
)

// Limits are the tunable protections of the API.
type Limits struct {
	// Request body caps, in bytes.
	MaxBody       int64
	MaxPushBody   int64
	MaxRotateBody int64
	// MaxBlob caps one item blob (decoded bytes).
	MaxBlob int
	// MaxPullBytes caps the blob bytes returned by one pull page.
	MaxPullBytes int64

	Prelogin RatePair
	Login    RatePair
	Recover  RatePair
	// Register is per IP only: the invite token is the credential.
	Register Rate
	// Updates is per IP, shared by update checks and downloads.
	Updates Rate
}

// DefaultLimits returns the production defaults.
func DefaultLimits() Limits {
	return Limits{
		MaxBody:       1 << 20,
		MaxPushBody:   16 << 20,
		MaxRotateBody: 64 << 20,
		MaxBlob:       256 << 10,
		MaxPullBytes:  8 << 20,
		Prelogin:      RatePair{Email: Rate{Burst: 20, Every: 30 * time.Second}, IP: Rate{Burst: 60, Every: 5 * time.Second}},
		Login:         RatePair{Email: Rate{Burst: 10, Every: time.Minute}, IP: Rate{Burst: 30, Every: 10 * time.Second}},
		Recover:       RatePair{Email: Rate{Burst: 5, Every: 5 * time.Minute}, IP: Rate{Burst: 10, Every: time.Minute}},
		Register:      Rate{Burst: 10, Every: time.Minute},
		// Loose: cheap public GETs, and a whole office may share one address.
		Updates: Rate{Burst: 120, Every: time.Second},
	}
}

// Session lifetimes.
const (
	AccessTTL = 15 * time.Minute
	// RefreshTTL is sliding: every refresh extends it.
	RefreshTTL = 60 * 24 * time.Hour
	InviteTTL  = 7 * 24 * time.Hour
)

// Deps are the dependencies shared by all handlers.
type Deps struct {
	Log     *slog.Logger
	Version string
	Store   store.Store
	// Pepper keys the HMAC of auth keys. Required.
	Pepper []byte
	// BootstrapToken lets the first user register; empty disables it.
	BootstrapToken string
	// TrustProxy honours X-Forwarded-For for rate limiting and
	// X-Forwarded-Proto for the URLs of app updates.
	TrustProxy bool
	// UpdatesDir holds manifest.json and the app update artifacts. It may be
	// missing or read-only; empty disables updates.
	UpdatesDir string
	// Now is the clock; nil means time.Now.
	Now func() time.Time
	// Limits overrides DefaultLimits when non-nil.
	Limits *Limits
}

type api struct {
	log        *slog.Logger
	version    string
	st         store.Store
	pepper     []byte
	fakeSalt   []byte // key for the deterministic salt of unknown emails
	dummyHash  []byte // compared against when the email is unknown
	bootstrap  [sha256.Size]byte
	bootstrapO bool
	trustProxy bool
	now        func() time.Time
	lim        Limits
	rl         *rateLimiter
	updates    *updateSource
}

// NewRouter builds the HTTP handler for the whole API.
func NewRouter(d Deps) http.Handler {
	a := &api{
		log: d.Log, version: d.Version, st: d.Store, pepper: d.Pepper,
		trustProxy: d.TrustProxy, now: d.Now, lim: DefaultLimits(),
	}
	if a.now == nil {
		a.now = time.Now
	}
	if d.Limits != nil {
		a.lim = *d.Limits
	}
	a.rl = newRateLimiter(a.now)
	a.updates = &updateSource{dir: d.UpdatesDir, log: d.Log}
	// Both are derived from the pepper so they are stable across restarts
	// and need no extra secret.
	a.fakeSalt = hmacSHA256(d.Pepper, []byte("sshpro/v1/prelogin-fake-salt"))
	a.dummyHash = hmacSHA256(d.Pepper, []byte("sshpro/v1/dummy-auth-hash"))
	if d.BootstrapToken != "" {
		a.bootstrap = sha256.Sum256([]byte(d.BootstrapToken))
		a.bootstrapO = true
	}

	mux := http.NewServeMux()
	pub := func(pattern string, h handlerFunc) { mux.Handle(pattern, a.handle(h)) }
	priv := func(pattern string, h authedFunc) { mux.Handle(pattern, a.handle(a.authed(h, false))) }
	// Routes that stay reachable while the account still has the temporary
	// password an admin gave it: enough to see the account, replace the key
	// material and sign out.
	privPending := func(pattern string, h authedFunc) { mux.Handle(pattern, a.handle(a.authed(h, true))) }

	pub("GET /healthz", a.health)

	// Public on purpose: an app that is not signed in must still update.
	pub("GET /v1/updates/{target}/{arch}", a.checkUpdate)
	pub("GET /v1/updates/files/{name}", a.downloadUpdate)

	pub("POST /v1/auth/prelogin", a.prelogin)
	pub("POST /v1/auth/register", a.register)
	pub("POST /v1/auth/login", a.login)
	pub("POST /v1/auth/refresh", a.refresh)
	privPending("POST /v1/auth/logout", a.logout)
	pub("POST /v1/auth/recover", a.recoverAccount)
	pub("POST /v1/auth/recover/start", a.recoverStart)

	privPending("GET /v1/me", a.getMe)
	privPending("POST /v1/me/rekey", a.rekey)
	priv("PUT /v1/me/password", a.changePassword)
	priv("GET /v1/me/devices", a.listDevices)
	priv("DELETE /v1/me/devices/{device_id}", a.revokeDevice)
	priv("POST /v1/users/lookup", a.lookupUser)

	priv("POST /v1/teams", a.createTeam)
	priv("DELETE /v1/teams/{team_id}", a.deleteTeam)
	priv("GET /v1/teams/{team_id}/members", a.listMembers)
	priv("POST /v1/teams/{team_id}/members", a.addMember)
	priv("PATCH /v1/teams/{team_id}/members/{user_id}", a.updateMemberRole)
	priv("POST /v1/teams/{team_id}/rotate-key", a.rotateKey)
	priv("GET /v1/teams/{team_id}/changes", a.pullChanges)
	priv("POST /v1/teams/{team_id}/changes", a.pushChanges)
	priv("GET /v1/teams/{team_id}/audit", a.listAudit)

	priv("GET /v1/admin/invites", a.listInvites)
	priv("POST /v1/admin/invites", a.createInvite)
	priv("DELETE /v1/admin/invites/{invite_id}", a.revokeInvite)
	priv("GET /v1/admin/users", a.listUsers)
	priv("POST /v1/admin/users", a.createUser)
	priv("PATCH /v1/admin/users/{user_id}", a.updateUser)
	priv("POST /v1/admin/users/{user_id}/reset", a.resetUser)

	return a.recoverPanics(a.accessLog(securityHeaders(mux)))
}

type handlerFunc func(w http.ResponseWriter, r *http.Request) error

type authedFunc func(w http.ResponseWriter, r *http.Request, sess *store.Session) error

func (a *api) handle(h handlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := h(w, r); err != nil {
			a.writeError(w, r, err)
		}
	})
}

// authed resolves the bearer access token before running h. Unless
// allowPending is set, accounts that must change their password are refused.
func (a *api) authed(h authedFunc, allowPending bool) handlerFunc {
	return func(w http.ResponseWriter, r *http.Request) error {
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok || token == "" || len(token) > maxTokenLen {
			return errInvalidToken
		}
		sess, err := a.st.SessionByAccessHash(r.Context(), hashToken(token))
		if err != nil {
			return err
		}
		if sess.MustChangePassword && !allowPending {
			return errPasswordChangeRequired
		}
		return h(w, r, sess)
	}
}

func (a *api) health(w http.ResponseWriter, _ *http.Request) error {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "version": a.version})
	return nil
}

// securityHeaders sets headers appropriate for a JSON-only API.
func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Cache-Control", "no-store")
		h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		if r.TLS != nil {
			h.Set("Strict-Transport-Security", "max-age=31536000")
		}
		next.ServeHTTP(w, r)
	})
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (s *statusWriter) WriteHeader(code int) {
	if s.status == 0 {
		s.status = code
	}
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusWriter) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	return s.ResponseWriter.Write(b)
}

func (s *statusWriter) Unwrap() http.ResponseWriter { return s.ResponseWriter }

// accessLog records one line per request. It deliberately logs only the
// method, path (ids only), status, duration and client address: never
// headers, query strings or bodies.
func (a *api) accessLog(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w}
		next.ServeHTTP(sw, r)
		a.log.Info("request",
			"method", r.Method, "path", r.URL.Path, "status", sw.status,
			"duration_ms", time.Since(start).Milliseconds(), "ip", a.clientIP(r))
	})
}

func (a *api) recoverPanics(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if v := recover(); v != nil {
				if v == http.ErrAbortHandler {
					panic(v)
				}
				a.log.Error("panic", "method", r.Method, "path", r.URL.Path, "panic", fmt.Sprint(v), "stack", string(debug.Stack()))
				writeJSON(w, http.StatusInternalServerError, errorBody{Code: "internal", Message: "internal error"})
			}
		}()
		next.ServeHTTP(w, r)
	})
}

func hmacSHA256(key, msg []byte) []byte {
	m := hmac.New(sha256.New, key)
	m.Write(msg)
	return m.Sum(nil)
}
