package httpapi

import (
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestLoginRateLimitPerEmail(t *testing.T) {
	e := newEnv(t, func(d *Deps) { d.Limits.Login.Email = Rate{Burst: 3, Every: time.Minute} })
	u := e.bootstrap()
	attempt := func(email string) *resp {
		return e.do("POST", "/v1/auth/login", "", J{"email": email, "auth_key": e64(rb(32)), "device_name": "x"})
	}
	for i := 0; i < 3; i++ {
		attempt(u.email).wantErr(401, "invalid_credentials")
	}
	r := attempt(" "+strings.ToUpper(u.email)).wantErr(429, "rate_limited")
	if secs, err := strconv.Atoi(r.hdr.Get("Retry-After")); err != nil || secs < 1 || secs > 60 {
		t.Fatalf("Retry-After = %q, want 1..60 seconds", r.hdr.Get("Retry-After"))
	}
	// Even the right password is refused while limited, and it is per email.
	e.do("POST", "/v1/auth/login", "", J{"email": u.email, "auth_key": e64(u.authKey), "device_name": "x"}).wantErr(429, "rate_limited")
	attempt("other@example.com").wantErr(401, "invalid_credentials")

	e.clock.Advance(time.Minute)
	e.do("POST", "/v1/auth/login", "", J{"email": u.email, "auth_key": e64(u.authKey), "device_name": "x"}).want(200)
	attempt(u.email).wantErr(429, "rate_limited")
}

func TestRateLimitPerIP(t *testing.T) {
	tight := Rate{Burst: 2, Every: time.Minute}
	e := newEnv(t, func(d *Deps) {
		d.Limits.Prelogin.IP, d.Limits.Login.IP, d.Limits.Recover.IP = tight, tight, tight
	})
	calls := map[string]func(i int) *resp{
		"prelogin": func(i int) *resp {
			return e.do("POST", "/v1/auth/prelogin", "", J{"email": "user" + strconv.Itoa(i) + "@example.com"})
		},
		"login": func(i int) *resp {
			return e.do("POST", "/v1/auth/login", "", J{"email": "user" + strconv.Itoa(i) + "@example.com", "auth_key": e64(rb(32)), "device_name": "x"})
		},
		"recover": func(i int) *resp {
			return e.do("POST", "/v1/auth/recover/start", "", J{"email": "user" + strconv.Itoa(i) + "@example.com", "recovery_auth_key": e64(rb(32))})
		},
	}
	for name, call := range calls {
		for i := 0; i < 2; i++ {
			if r := call(i); r.code == 429 {
				t.Fatalf("%s: limited too early", name)
			}
		}
		r := call(2).wantErr(429, "rate_limited")
		if r.hdr.Get("Retry-After") == "" {
			t.Fatalf("%s: no Retry-After", name)
		}
	}
	// recover and recover/start share the budget.
	e.do("POST", "/v1/auth/recover", "", J{}).wantErr(429, "rate_limited")

	// Another address has its own budget; a forged X-Forwarded-For does not.
	e.remote = "192.0.2.99:1234"
	calls["prelogin"](0).want(200)
	e.remote = "192.0.2.10:40000"
	e.doHdr("POST", "/v1/auth/prelogin", "", J{"email": "a@example.com"}, map[string]string{"X-Forwarded-For": "203.0.113.7"}).wantErr(429, "rate_limited")
}

func TestRateLimitBehindTrustedProxy(t *testing.T) {
	e := newEnv(t, func(d *Deps) {
		d.TrustProxy = true
		d.Limits.Prelogin.IP = Rate{Burst: 1, Every: time.Minute}
	})
	from := func(xff string) *resp {
		return e.doHdr("POST", "/v1/auth/prelogin", "", J{"email": "a@example.com"}, map[string]string{"X-Forwarded-For": xff})
	}
	from("203.0.113.7").want(200)
	from("203.0.113.7").wantErr(429, "rate_limited")
	from("203.0.113.8").want(200)
	// Only the entry appended by the proxy counts; the client-supplied part is ignored.
	from("198.51.100.1, 203.0.113.8").wantErr(429, "rate_limited")
	// IPv6 clients are limited per /64.
	from("2001:db8:1:2::1").want(200)
	from("2001:db8:1:2:ffff::2").wantErr(429, "rate_limited")
}

func TestBodySizeLimits(t *testing.T) {
	e := newEnv(t, func(d *Deps) {
		d.Limits.MaxBody = 4 << 10
		d.Limits.MaxPushBody = 128 << 10
		d.Limits.MaxRotateBody = 200 << 10
		d.Limits.MaxBlob = 8 << 10
	})
	alice := e.bootstrap()
	teamID := e.team(alice, nil)
	base := "/v1/teams/" + teamID

	// Ordinary endpoints: small cap, enforced before and after authentication.
	huge := `{"email":"a@example.com","pad":"` + strings.Repeat("x", 5<<10) + `"}`
	e.do("POST", "/v1/auth/prelogin", "", huge).wantErr(413, "body_too_large")
	e.do("POST", "/v1/users/lookup", alice.access, huge).wantErr(413, "body_too_large")
	e.do("POST", "/v1/teams", alice.access, J{"id": newUUID(), "wrapped_key": e64(rb(4 << 10))}).wantErr(413, "body_too_large")

	// Push: a larger body is fine, but each blob is capped...
	if res := e.push(alice, teamID, change(newUUID(), 0, 1, rb(8<<10))); res[0]["status"] != "applied" {
		t.Fatalf("blob at the cap: %v", res)
	}
	e.do("POST", base+"/changes", alice.access, J{"changes": []J{change(newUUID(), 0, 1, rb(8<<10+1))}}).wantErr(400, "invalid_request")
	// ...and so is the whole request, and the number of changes.
	var many []J
	for i := 0; i < 13; i++ {
		many = append(many, change(newUUID(), 0, 1, rb(8<<10)))
	}
	e.do("POST", base+"/changes", alice.access, J{"changes": many}).wantErr(413, "body_too_large")
	many = nil
	for i := 0; i < 501; i++ {
		many = append(many, change(newUUID(), 0, 1, rb(8)))
	}
	e.do("POST", base+"/changes", alice.access, J{"changes": many}).wantErr(400, "invalid_request")
	if res := e.push(alice, teamID, many[:500]...); res[499]["status"] != "applied" {
		t.Fatalf("500 changes must be accepted: %v", res[499])
	}

	// Rotate-key has its own, larger cap.
	var items []J
	for i := 0; i < 20; i++ {
		items = append(items, J{"id": newUUID(), "blob": e64(rb(8 << 10))})
	}
	e.do("POST", base+"/rotate-key", alice.access, J{
		"base_seq": 501, "new_key_version": 2, "remove_members": []string{},
		"wrapped_keys": []J{{"user_id": alice.id, "wrapped_key": e64(rb(80))}}, "items": items,
	}).wantErr(413, "body_too_large")
	e.do("POST", base+"/rotate-key", alice.access, J{
		"base_seq": 501, "new_key_version": 2, "remove_members": []string{},
		"wrapped_keys": []J{{"user_id": alice.id, "wrapped_key": e64(rb(80))}},
		"items":        []J{{"id": newUUID(), "blob": e64(rb(8<<10 + 1))}},
	}).wantErr(400, "invalid_request")

	// Deleted items carry no blob; live ones must.
	bad := change(newUUID(), 0, 1, rb(8))
	bad["deleted"] = true
	e.do("POST", base+"/changes", alice.access, J{"changes": []J{bad}}).wantErr(400, "invalid_request")
	bad = change(newUUID(), 0, 1, nil)
	bad["deleted"] = false
	e.do("POST", base+"/changes", alice.access, J{"changes": []J{bad}}).wantErr(400, "invalid_request")
}
