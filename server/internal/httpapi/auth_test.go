package httpapi

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"strings"
	"testing"
	"time"
)

func TestHealthAndHeaders(t *testing.T) {
	e := newEnv(t)
	r := e.do("GET", "/healthz", "", nil).want(200)
	if o := r.obj(); o["status"] != "ok" || o["version"] != "test" {
		t.Fatalf("unexpected body: %v", o)
	}
	for k, v := range map[string]string{
		"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Type": "application/json",
	} {
		if got := r.hdr.Get(k); got != v {
			t.Errorf("%s = %q, want %q", k, got, v)
		}
	}
	e.do("POST", "/healthz", "", nil).want(405)
}

func TestAuthenticationRequired(t *testing.T) {
	e := newEnv(t)
	for _, c := range [][2]string{
		{"GET", "/v1/me"}, {"GET", "/v1/me/devices"}, {"POST", "/v1/auth/logout"},
		{"POST", "/v1/teams"}, {"GET", "/v1/admin/invites"},
		{"GET", "/v1/teams/" + newUUID() + "/changes?since=0"},
	} {
		e.do(c[0], c[1], "", nil).wantErr(401, "invalid_token")
		e.do(c[0], c[1], "not-a-real-token", nil).wantErr(401, "invalid_token")
	}
}

func TestBootstrapThenInviteOnlyRegistration(t *testing.T) {
	e := newEnv(t)

	// Nobody can register without the bootstrap token while there are no users.
	first := newUserData("Admin@Example.com ")
	e.do("POST", "/v1/auth/register", "", first.registerBody("wrong-token")).wantErr(403, "invalid_invite")

	sess := e.do("POST", "/v1/auth/register", "", first.registerBody(testBootstrapToken)).want(201).obj()
	first.adopt(sess)
	acc := sess["account"].(J)
	if acc["is_server_admin"] != true || acc["email"] != "admin@example.com" || acc["user_id"] != first.id {
		t.Fatalf("unexpected account: %v", acc)
	}
	teams := acc["teams"].([]any)
	if len(teams) != 1 {
		t.Fatalf("want exactly the personal team, got %v", teams)
	}
	pt := teams[0].(J)
	if pt["team_id"] != first.personalTeam || pt["personal"] != true || pt["role"] != "admin" ||
		num(pt["key_version"]) != 1 || num(pt["seq"]) != 0 || !bytes.Equal(d64(t, pt["wrapped_key"]), first.personalKey) {
		t.Fatalf("unexpected personal team: %v", pt)
	}
	if num(sess["tokens"].(J)["expires_in"]) != 900 {
		t.Fatalf("expires_in = %v, want 900", sess["tokens"].(J)["expires_in"])
	}

	// The bootstrap token is dead once a user exists.
	e.do("POST", "/v1/auth/register", "", newUserData("eve@example.com").registerBody(testBootstrapToken)).wantErr(403, "invalid_invite")

	// Invites: only server admins, bound to an email, single use, expiring.
	bob := e.join(first, "bob@example.com")
	if e.do("GET", "/v1/me", bob.access, nil).want(200).obj()["is_server_admin"] != false {
		t.Fatal("invited user must not be server admin")
	}
	e.do("POST", "/v1/admin/invites", bob.access, J{"email": "x@example.com"}).wantErr(403, "server_admin_required")
	e.do("GET", "/v1/admin/invites", bob.access, nil).wantErr(403, "server_admin_required")
	e.do("DELETE", "/v1/admin/invites/"+newUUID(), bob.access, nil).wantErr(403, "server_admin_required")
	e.do("POST", "/v1/admin/invites", first.access, J{"email": "bob@example.com"}).wantErr(409, "email_taken")

	carolToken := e.invite(first, " Carol@Example.com")
	e.do("POST", "/v1/auth/register", "", newUserData("carol@example.com").registerBody("garbage")).wantErr(403, "invalid_invite")
	e.do("POST", "/v1/auth/register", "", newUserData("mallory@example.com").registerBody(carolToken)).wantErr(403, "invalid_invite")
	carol := newUserData("carol@example.com")
	e.do("POST", "/v1/auth/register", "", carol.registerBody(carolToken)).want(201)
	// Used invite.
	e.do("POST", "/v1/auth/register", "", newUserData("carol@example.com").registerBody(carolToken)).wantErr(403, "invalid_invite")

	// Expired invite.
	daveToken := e.invite(first, "dave@example.com")
	e.clock.Advance(InviteTTL + time.Minute)
	first.adopt(e.login(first)) // the access token expired meanwhile
	e.do("POST", "/v1/auth/register", "", newUserData("dave@example.com").registerBody(daveToken)).wantErr(403, "invalid_invite")
	if n := len(e.do("GET", "/v1/admin/invites", first.access, nil).want(200).arr()); n != 0 {
		t.Fatalf("expired invite still listed (%d)", n)
	}

	// Listing and revoking.
	erinToken := e.invite(first, "erin@example.com")
	list := e.do("GET", "/v1/admin/invites", first.access, nil).want(200).arr()
	if len(list) != 1 {
		t.Fatalf("want 1 pending invite, got %v", list)
	}
	inv := list[0].(J)
	if inv["email"] != "erin@example.com" || inv["token"] != nil || str(inv["expires_at"]) == "" || str(inv["created_at"]) == "" {
		t.Fatalf("unexpected invite: %v", inv)
	}
	e.do("DELETE", "/v1/admin/invites/"+str(inv["invite_id"]), first.access, nil).want(204)
	e.do("DELETE", "/v1/admin/invites/"+str(inv["invite_id"]), first.access, nil).wantErr(404, "invite_not_found")
	e.do("POST", "/v1/auth/register", "", newUserData("erin@example.com").registerBody(erinToken)).wantErr(403, "invalid_invite")

	// Client-chosen ids cannot collide with existing ones.
	frank := newUserData("frank@example.com")
	frank.id = bob.id
	e.do("POST", "/v1/auth/register", "", frank.registerBody(e.invite(first, frank.email))).wantErr(409, "id_taken")
}

func TestBootstrapDisabledWithoutToken(t *testing.T) {
	e := newEnv(t, func(d *Deps) { d.BootstrapToken = "" })
	e.do("POST", "/v1/auth/register", "", newUserData("a@example.com").registerBody("anything")).wantErr(403, "invalid_invite")
}

func TestStoredCredentialsAreHashed(t *testing.T) {
	e := newEnv(t)
	u := e.bootstrap()
	stored, err := e.st.UserByEmail(context.Background(), u.email)
	if err != nil {
		t.Fatal(err)
	}
	mac := func(key []byte) []byte {
		m := hmac.New(sha256.New, e.pepper)
		m.Write(key)
		return m.Sum(nil)
	}
	if !bytes.Equal(stored.AuthHash, mac(u.authKey)) || !bytes.Equal(stored.RecoveryAuthHash, mac(u.recoveryKey)) {
		t.Fatal("stored hashes are not HMAC-SHA256(pepper, key)")
	}
	// Nothing secret may reach the logs.
	e.login(u)
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": u.refresh}).want(200)
	logs := e.logs.String()
	if !strings.Contains(logs, "/v1/auth/login") {
		t.Fatal("access log missing; the leak check below would be vacuous")
	}
	for name, secret := range map[string]string{
		"auth_key": e64(u.authKey), "recovery_auth_key": e64(u.recoveryKey),
		"access token": u.access, "refresh token": u.refresh, "bootstrap token": testBootstrapToken,
		"email": u.email,
	} {
		if strings.Contains(logs, secret) {
			t.Errorf("%s leaked into the logs", name)
		}
	}
}

func TestLoginAndNoUserEnumeration(t *testing.T) {
	e := newEnv(t)
	u := e.bootstrap()

	sess := e.do("POST", "/v1/auth/login", "", J{"email": "  ADMIN@example.COM ", "auth_key": e64(u.authKey), "device_name": "laptop"}).want(200).obj()
	acc := sess["account"].(J)
	if acc["user_id"] != u.id || !bytes.Equal(d64(t, acc["enc_private_key"]), u.encPriv) ||
		!bytes.Equal(d64(t, acc["public_key"]), u.pub) || !bytes.Equal(d64(t, acc["kdf"].(J)["salt"]), u.salt) {
		t.Fatalf("unexpected account: %v", acc)
	}
	if str(sess["device_id"]) == u.deviceID {
		t.Fatal("login must create a new device")
	}
	e.do("GET", "/v1/me", str(sess["tokens"].(J)["access_token"]), nil).want(200)

	wrong := e.do("POST", "/v1/auth/login", "", J{"email": u.email, "auth_key": e64(rb(32)), "device_name": "x"}).wantErr(401, "invalid_credentials")
	unknown := e.do("POST", "/v1/auth/login", "", J{"email": "nobody@example.com", "auth_key": e64(rb(32)), "device_name": "x"}).wantErr(401, "invalid_credentials")
	if !bytes.Equal(wrong.body, unknown.body) {
		t.Fatalf("wrong password and unknown email are distinguishable:\n%s\n%s", wrong.body, unknown.body)
	}
	if wrong.hdr.Get("WWW-Authenticate") != unknown.hdr.Get("WWW-Authenticate") {
		t.Fatal("headers differ between wrong password and unknown email")
	}
}

func TestPreloginHidesUnknownEmails(t *testing.T) {
	e := newEnv(t)
	u := e.bootstrap()

	real := e.do("POST", "/v1/auth/prelogin", "", J{"email": u.email}).want(200).obj()
	if !bytes.Equal(d64(t, real["salt"]), u.salt) {
		t.Fatal("prelogin must return the user's salt")
	}

	a1 := e.do("POST", "/v1/auth/prelogin", "", J{"email": "ghost@example.com"}).want(200).obj()
	a2 := e.do("POST", "/v1/auth/prelogin", "", J{"email": " Ghost@Example.com"}).want(200).obj()
	other := e.do("POST", "/v1/auth/prelogin", "", J{"email": "ghost2@example.com"}).want(200).obj()
	if a1["salt"] != a2["salt"] {
		t.Fatal("fake salt is not stable for the same email")
	}
	if a1["salt"] == other["salt"] {
		t.Fatal("fake salt does not depend on the email")
	}
	// Same shape as a real answer registered with the default parameters.
	if len(d64(t, a1["salt"])) != len(u.salt) || len(a1) != len(real) {
		t.Fatalf("fake answer has a different shape: %v vs %v", a1, real)
	}
	for _, k := range []string{"algorithm", "memory_kib", "iterations", "parallelism"} {
		if a1[k] != real[k] {
			t.Errorf("%s: fake %v, real %v", k, a1[k], real[k])
		}
	}

	// A different server secret gives different fake salts.
	e2 := newEnv(t)
	if b := e2.do("POST", "/v1/auth/prelogin", "", J{"email": "ghost@example.com"}).want(200).obj(); b["salt"] == a1["salt"] {
		t.Fatal("fake salt does not depend on the server secret")
	}
}

func TestRefreshRotationAndReuseDetection(t *testing.T) {
	e := newEnv(t)
	u := e.bootstrap()

	t1 := e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": u.refresh}).want(200).obj()
	access1, refresh1 := str(t1["access_token"]), str(t1["refresh_token"])
	if access1 == u.access || refresh1 == u.refresh || num(t1["expires_in"]) != 900 {
		t.Fatalf("tokens were not rotated: %v", t1)
	}
	e.do("GET", "/v1/me", u.access, nil).wantErr(401, "invalid_token") // superseded
	e.do("GET", "/v1/me", access1, nil).want(200)

	t2 := e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": refresh1}).want(200).obj()
	access2, refresh2 := str(t2["access_token"]), str(t2["refresh_token"])
	e.do("GET", "/v1/me", access2, nil).want(200)

	// Replaying an already-rotated token revokes the whole device.
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": u.refresh}).wantErr(401, "invalid_token")
	e.do("GET", "/v1/me", access2, nil).wantErr(401, "invalid_token")
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": refresh2}).wantErr(401, "invalid_token")

	// Other devices of the user are unaffected.
	other := e.login(u)
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": "unknown"}).wantErr(401, "invalid_token")
	e.do("GET", "/v1/me", str(other["tokens"].(J)["access_token"]), nil).want(200)
}

func TestTokenExpiry(t *testing.T) {
	e := newEnv(t)
	u := e.bootstrap()

	e.clock.Advance(AccessTTL - time.Second)
	e.do("GET", "/v1/me", u.access, nil).want(200)
	e.clock.Advance(2 * time.Second)
	e.do("GET", "/v1/me", u.access, nil).wantErr(401, "invalid_token")

	tokens := e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": u.refresh}).want(200).obj()
	e.do("GET", "/v1/me", str(tokens["access_token"]), nil).want(200)

	e.clock.Advance(RefreshTTL + time.Second)
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": str(tokens["refresh_token"])}).wantErr(401, "invalid_token")
}

func TestLogoutAndDeviceRevocation(t *testing.T) {
	e := newEnv(t)
	u := e.bootstrap()
	bob := e.join(u, "bob@example.com")

	second := e.login(u)
	secondAccess, secondID := str(second["tokens"].(J)["access_token"]), str(second["device_id"])

	devices := e.do("GET", "/v1/me/devices", u.access, nil).want(200).arr()
	if len(devices) != 2 {
		t.Fatalf("want 2 devices, got %v", devices)
	}
	current := 0
	for _, d := range devices {
		d := d.(J)
		if d["current"] == true {
			current++
			if d["device_id"] != u.deviceID || d["name"] != "test device" {
				t.Fatalf("wrong current device: %v", d)
			}
		}
		if _, err := time.Parse(time.RFC3339, str(d["created_at"])); err != nil {
			t.Fatalf("created_at is not RFC 3339: %v", d["created_at"])
		}
		if _, err := time.Parse(time.RFC3339, str(d["last_seen_at"])); err != nil {
			t.Fatalf("last_seen_at is not RFC 3339: %v", d["last_seen_at"])
		}
	}
	if current != 1 {
		t.Fatalf("want exactly one current device, got %d", current)
	}

	// Another user's device is invisible.
	e.do("DELETE", "/v1/me/devices/"+secondID, bob.access, nil).wantErr(404, "device_not_found")
	e.do("GET", "/v1/me", secondAccess, nil).want(200)
	e.do("DELETE", "/v1/me/devices/not-a-uuid", u.access, nil).want(400)

	e.do("DELETE", "/v1/me/devices/"+secondID, u.access, nil).want(204)
	e.do("GET", "/v1/me", secondAccess, nil).wantErr(401, "invalid_token")
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": str(second["tokens"].(J)["refresh_token"])}).wantErr(401, "invalid_token")
	e.do("DELETE", "/v1/me/devices/"+secondID, u.access, nil).wantErr(404, "device_not_found")

	e.do("POST", "/v1/auth/logout", u.access, nil).want(204)
	e.do("GET", "/v1/me", u.access, nil).wantErr(401, "invalid_token")
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": u.refresh}).wantErr(401, "invalid_token")
}

func TestChangePassword(t *testing.T) {
	e := newEnv(t)
	u := e.bootstrap()
	other := e.login(u)
	otherAccess := str(other["tokens"].(J)["access_token"])

	newKey, newSalt, newEnc := rb(32), rb(16), rb(301)
	body := func(current []byte) J {
		return J{"current_auth_key": e64(current), "new_auth_key": e64(newKey), "kdf": kdfBody(newSalt), "enc_private_key": e64(newEnc)}
	}
	e.do("PUT", "/v1/me/password", u.access, body(rb(32))).wantErr(401, "invalid_credentials")
	e.do("GET", "/v1/me", otherAccess, nil).want(200) // a failed attempt changes nothing

	e.do("PUT", "/v1/me/password", u.access, body(u.authKey)).want(204)

	// The other device is revoked, this one survives.
	e.do("GET", "/v1/me", otherAccess, nil).wantErr(401, "invalid_token")
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": str(other["tokens"].(J)["refresh_token"])}).wantErr(401, "invalid_token")
	me := e.do("GET", "/v1/me", u.access, nil).want(200).obj()
	if !bytes.Equal(d64(t, me["enc_private_key"]), newEnc) || !bytes.Equal(d64(t, me["kdf"].(J)["salt"]), newSalt) {
		t.Fatal("key material was not replaced")
	}

	e.do("POST", "/v1/auth/login", "", J{"email": u.email, "auth_key": e64(u.authKey), "device_name": "x"}).wantErr(401, "invalid_credentials")
	e.do("POST", "/v1/auth/login", "", J{"email": u.email, "auth_key": e64(newKey), "device_name": "x"}).want(200)
}

func TestRecoveryFlow(t *testing.T) {
	e := newEnv(t)
	u := e.bootstrap()
	second := e.login(u)

	// Step 1: prove knowledge of the recovery key, get the recovery envelope.
	bad := e.do("POST", "/v1/auth/recover/start", "", J{"email": u.email, "recovery_auth_key": e64(rb(32))}).wantErr(401, "invalid_credentials")
	ghost := e.do("POST", "/v1/auth/recover/start", "", J{"email": "ghost@example.com", "recovery_auth_key": e64(rb(32))}).wantErr(401, "invalid_credentials")
	if !bytes.Equal(bad.body, ghost.body) {
		t.Fatal("recover/start distinguishes unknown emails")
	}
	// The login key is not a recovery key.
	e.do("POST", "/v1/auth/recover/start", "", J{"email": u.email, "recovery_auth_key": e64(u.authKey)}).wantErr(401, "invalid_credentials")

	start := e.do("POST", "/v1/auth/recover/start", "", J{"email": u.email, "recovery_auth_key": e64(u.recoveryKey)}).want(200).obj()
	if start["user_id"] != u.id || !bytes.Equal(d64(t, start["enc_private_key_recovery"]), u.encPrivRec) {
		t.Fatalf("unexpected recovery material: %v", start)
	}

	// Step 2: set the new password.
	newKey, newSalt, newEnc := rb(32), rb(16), rb(301)
	body := func(rk []byte) J {
		return J{"email": u.email, "recovery_auth_key": e64(rk), "new_auth_key": e64(newKey),
			"kdf": kdfBody(newSalt), "enc_private_key": e64(newEnc), "device_name": "recovered"}
	}
	e.do("POST", "/v1/auth/recover", "", body(rb(32))).wantErr(401, "invalid_credentials")
	e.do("GET", "/v1/me", u.access, nil).want(200)

	sess := e.do("POST", "/v1/auth/recover", "", body(u.recoveryKey)).want(200).obj()
	access := str(sess["tokens"].(J)["access_token"])
	acc := sess["account"].(J)
	if !bytes.Equal(d64(t, acc["enc_private_key"]), newEnc) || len(acc["teams"].([]any)) != 1 {
		t.Fatalf("unexpected account after recovery: %v", acc)
	}

	// Every previous device is revoked; only the new session works.
	e.do("GET", "/v1/me", u.access, nil).wantErr(401, "invalid_token")
	e.do("GET", "/v1/me", str(second["tokens"].(J)["access_token"]), nil).wantErr(401, "invalid_token")
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": u.refresh}).wantErr(401, "invalid_token")
	if devices := e.do("GET", "/v1/me/devices", access, nil).want(200).arr(); len(devices) != 1 || devices[0].(J)["name"] != "recovered" {
		t.Fatalf("unexpected devices: %v", devices)
	}

	e.do("POST", "/v1/auth/login", "", J{"email": u.email, "auth_key": e64(u.authKey), "device_name": "x"}).wantErr(401, "invalid_credentials")
	e.do("POST", "/v1/auth/login", "", J{"email": u.email, "auth_key": e64(newKey), "device_name": "x"}).want(200)
}

func TestInputValidation(t *testing.T) {
	e := newEnv(t)
	admin := e.bootstrap()

	mutate := func(f func(J)) J {
		b := newUserData("new@example.com").registerBody(e.invite(admin, "new@example.com"))
		f(b)
		return b
	}
	cases := map[string]J{
		"bad uuid":          mutate(func(b J) { b["user_id"] = "1234" }),
		"uuid without dash": mutate(func(b J) { b["user_id"] = strings.ReplaceAll(newUUID(), "-", "") }),
		"bad email":         mutate(func(b J) { b["email"] = "not an email" }),
		"padded base64":     mutate(func(b J) { b["auth_key"] = e64(rb(32)) + "=" }),
		"std base64":        mutate(func(b J) { b["auth_key"] = "++++////++++////++++////" }),
		"short auth key":    mutate(func(b J) { b["auth_key"] = e64(rb(8)) }),
		"bad public key":    mutate(func(b J) { b["public_key"] = e64(rb(31)) }),
		"weak kdf memory":   mutate(func(b J) { b["kdf"].(J)["memory_kib"] = 19455 }),
		"weak kdf iter":     mutate(func(b J) { b["kdf"].(J)["iterations"] = 1 }),
		"kdf parallelism":   mutate(func(b J) { b["kdf"].(J)["parallelism"] = 0 }),
		"kdf memory > 1GiB": mutate(func(b J) { b["kdf"].(J)["memory_kib"] = 1024*1024 + 1 }),
		"kdf iter > 16":     mutate(func(b J) { b["kdf"].(J)["iterations"] = 17 }),
		"kdf par > 16":      mutate(func(b J) { b["kdf"].(J)["parallelism"] = 17 }),
		"kdf algorithm":     mutate(func(b J) { b["kdf"].(J)["algorithm"] = "pbkdf2" }),
		"short salt":        mutate(func(b J) { b["kdf"].(J)["salt"] = e64(rb(8)) }),
		"long device name":  mutate(func(b J) { b["device_name"] = strings.Repeat("x", 101) }),
		"empty device name": mutate(func(b J) { b["device_name"] = " " }),
		"huge private key":  mutate(func(b J) { b["enc_private_key"] = e64(rb(5000)) }),
		"missing team key":  mutate(func(b J) { b["personal_team"].(J)["wrapped_key"] = "" }),
		"wrong type":        mutate(func(b J) { b["auth_key"] = 42 }),
		"missing token":     mutate(func(b J) { delete(b, "invite_token") }),
	}
	for name, body := range cases {
		if r := e.do("POST", "/v1/auth/register", "", body); r.code != 400 {
			t.Errorf("%s: status = %d, want 400; body %s", name, r.code, r.body)
		}
	}
	e.do("POST", "/v1/auth/register", "", `{"email":`).wantErr(400, "invalid_json")
	e.do("POST", "/v1/auth/prelogin", "", `{"email":"a@example.com"} {"x":1}`).wantErr(400, "invalid_json")
	e.do("POST", "/v1/auth/prelogin", "", J{"email": "nope"}).wantErr(400, "invalid_request")
	e.doHdr("POST", "/v1/auth/prelogin", "", `{"email":"a@example.com"}`, map[string]string{"Content-Type": "text/plain"}).
		wantErr(415, "unsupported_media_type")
}
