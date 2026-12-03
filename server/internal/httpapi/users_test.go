package httpapi

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"errors"
	"strings"
	"testing"
	"time"

	"sshpro/server/internal/store"
)

// createBody is the admin-side creation request for u.
func (u *user) createBody(teams ...J) J {
	b := u.registerBody("")
	delete(b, "invite_token")
	delete(b, "device_name")
	if teams != nil {
		b["teams"] = teams
	}
	return b
}

func grant(team, role string, keyVersion int, key []byte) J {
	return J{"team_id": team, "role": role, "key_version": keyVersion, "wrapped_key": e64(key)}
}

// create makes admin create an account; the new user is not signed in.
func (e *env) create(admin *user, email string, teams ...J) *user {
	e.t.Helper()
	u := newUserData(email)
	e.do("POST", "/v1/admin/users", admin.access, u.createBody(teams...)).want(201)
	return u
}

// rekeyBody replaces u's material with fresh's, proving current.
func rekeyBody(current []byte, fresh *user, wrapped ...J) J {
	return J{
		"current_auth_key": e64(current), "new_auth_key": e64(fresh.authKey), "kdf": kdfBody(fresh.salt),
		"public_key": e64(fresh.pub), "enc_private_key": e64(fresh.encPriv),
		"enc_private_key_recovery": e64(fresh.encPrivRec), "recovery_auth_key": e64(fresh.recoveryKey),
		"wrapped_keys": wrapped,
	}
}

func teamKey(team string, keyVersion int, key []byte) J {
	return J{"team_id": team, "key_version": keyVersion, "wrapped_key": e64(key)}
}

// rekey moves u off its temporary password, keeping the same team keys.
func (e *env) rekey(u *user) {
	e.t.Helper()
	fresh := newUserData(u.email)
	var wrapped []J
	teams, _ := e.do("GET", "/v1/me", u.access, nil).want(200).obj()["teams"].([]any)
	for _, m := range teams {
		m := m.(J)
		wrapped = append(wrapped, J{"team_id": m["team_id"], "key_version": m["key_version"], "wrapped_key": e64(rb(80))})
	}
	e.do("POST", "/v1/me/rekey", u.access, rekeyBody(u.authKey, fresh, wrapped...)).want(200)
	u.authKey, u.recoveryKey, u.salt, u.pub, u.encPriv, u.encPrivRec = fresh.authKey, fresh.recoveryKey, fresh.salt, fresh.pub, fresh.encPriv, fresh.encPrivRec
}

// adminUser returns the admin listing entry of a user, or nil.
func (e *env) adminUser(admin *user, id string) J {
	e.t.Helper()
	for _, u := range e.do("GET", "/v1/admin/users", admin.access, nil).want(200).arr() {
		if u.(J)["user_id"] == id {
			return u.(J)
		}
	}
	return nil
}

func auditActions(e *env, admin *user, team string) map[string]J {
	e.t.Helper()
	seen := map[string]J{}
	for _, ev := range e.do("GET", "/v1/teams/"+team+"/audit", admin.access, nil).want(200).arr() {
		if _, dup := seen[str(ev.(J)["action"])]; !dup { // newest first: keep the latest of each
			seen[str(ev.(J)["action"])] = ev.(J)
		}
	}
	return seen
}

func TestAdminCreatesUser(t *testing.T) {
	e := newEnv(t)
	admin := e.bootstrap()
	carol := e.join(admin, "carol@example.com")
	teamID := e.team(admin, nil)
	carolTeam := e.team(carol, map[*user]string{admin: "member"}) // admin is a plain member here
	e.clock.Advance(time.Second)                                  // so the listing order of carol's teams is defined
	strangerTeam := e.team(carol, nil)

	bob := newUserData(" Bob@Example.com")
	bobTeamKey := rb(80)
	created := e.do("POST", "/v1/admin/users", admin.access, bob.createBody(grant(teamID, "member", 1, bobTeamKey))).want(201).obj()
	bob.email = "bob@example.com"
	if len(created) != 8 || created["user_id"] != bob.id || created["email"] != bob.email || created["is_server_admin"] != false ||
		created["disabled"] != false || created["must_change_password"] != true || !bytes.Equal(d64(t, created["public_key"]), bob.pub) {
		t.Fatalf("unexpected AdminUser: %v", created)
	}
	if _, err := time.Parse(time.RFC3339, str(created["created_at"])); err != nil {
		t.Fatalf("created_at is not RFC 3339: %v", created["created_at"])
	}
	teams := created["teams"].([]any)
	if len(teams) != 2 {
		t.Fatalf("want personal + shared team, got %v", teams)
	}
	if pt := teams[0].(J); len(pt) != 4 || pt["team_id"] != bob.personalTeam || pt["personal"] != true || pt["role"] != "admin" || num(pt["key_version"]) != 1 {
		t.Fatalf("unexpected personal team: %v", pt)
	}
	if st := teams[1].(J); st["team_id"] != teamID || st["personal"] != false || st["role"] != "member" || num(st["key_version"]) != 1 {
		t.Fatalf("unexpected shared team: %v", st)
	}

	// The audit trail of the team records who added the user.
	if ev := auditActions(e, admin, teamID)["member_added"]; ev == nil || ev["target_user_id"] != bob.id || ev["actor_id"] != admin.id || ev["detail"] != "role=member" {
		t.Fatalf("member_added not audited: %v", ev)
	}

	// No session was created: the user signs in with the temporary password
	// and is told to change it.
	sess := e.login(bob)
	bob.adopt(sess)
	acc := sess["account"].(J)
	if acc["must_change_password"] != true || acc["user_id"] != bob.id || acc["is_server_admin"] != false ||
		!bytes.Equal(d64(t, acc["enc_private_key"]), bob.encPriv) || !bytes.Equal(d64(t, acc["kdf"].(J)["salt"]), bob.salt) {
		t.Fatalf("unexpected account: %v", acc)
	}
	if n := len(e.do("GET", "/v1/admin/users", admin.access, nil).want(200).arr()); n != 3 {
		t.Fatalf("want 3 users listed, got %d", n)
	}
	if m := e.membership(bob, bob.personalTeam); m == nil || !bytes.Equal(d64(t, m["wrapped_key"]), bob.personalKey) {
		t.Fatalf("personal team key did not round-trip: %v", m)
	}
	if m := e.membership(bob, teamID); m == nil || m["role"] != "member" || !bytes.Equal(d64(t, m["wrapped_key"]), bobTeamKey) {
		t.Fatalf("shared team key did not round-trip: %v", m)
	}
	// Accounts that were not created by an admin are not affected.
	if e.do("GET", "/v1/me", admin.access, nil).want(200).obj()["must_change_password"] != false {
		t.Fatal("the bootstrap admin must not have to change its password")
	}
	if e.do("GET", "/v1/me", carol.access, nil).want(200).obj()["must_change_password"] != false {
		t.Fatal("an invited user must not have to change its password")
	}

	// Rejections.
	with := func(f func(u *user, b J), teams ...J) J {
		u := newUserData("new@example.com")
		b := u.createBody(teams...)
		f(u, b)
		return b
	}
	none := func(*user, J) {}
	post := func(body J) *resp { return e.do("POST", "/v1/admin/users", admin.access, body) }
	post(with(func(_ *user, b J) { b["email"] = "BOB@example.com" })).wantErr(409, "email_taken")
	post(with(func(_ *user, b J) { b["user_id"] = bob.id })).wantErr(409, "id_taken")
	post(with(func(_ *user, b J) { b["personal_team"].(J)["id"] = teamID })).wantErr(409, "id_taken")
	post(with(none, grant(newUUID(), "member", 1, rb(80)))).wantErr(404, "not_found")
	post(with(none, grant(strangerTeam, "member", 1, rb(80)))).wantErr(404, "not_found")
	post(with(none, grant(carolTeam, "member", 1, rb(80)))).wantErr(403, "admin_required")
	post(with(none, grant(admin.personalTeam, "member", 1, rb(80)))).wantErr(403, "personal_team")
	post(with(none, grant(teamID, "member", 2, rb(80)))).wantErr(409, "key_version_mismatch")
	// One bad team spoils the whole request.
	post(with(none, grant(teamID, "member", 1, rb(80)), grant(carolTeam, "member", 1, rb(80)))).wantErr(403, "admin_required")
	for name, body := range map[string]J{
		"bad user id":      with(func(_ *user, b J) { b["user_id"] = "nope" }),
		"bad email":        with(func(_ *user, b J) { b["email"] = "nope" }),
		"short auth key":   with(func(_ *user, b J) { b["auth_key"] = e64(rb(8)) }),
		"missing recovery": with(func(_ *user, b J) { delete(b, "recovery_auth_key") }),
		"bad public key":   with(func(_ *user, b J) { b["public_key"] = e64(rb(31)) }),
		"weak kdf":         with(func(_ *user, b J) { b["kdf"].(J)["iterations"] = 1 }),
		"no personal key":  with(func(_ *user, b J) { b["personal_team"].(J)["wrapped_key"] = "" }),
		"bad role":         with(none, grant(teamID, "owner", 1, rb(80))),
		"key version 0":    with(none, grant(teamID, "member", 0, rb(80))),
		"empty team key":   with(none, grant(teamID, "member", 1, nil)),
		"team twice":       with(none, grant(teamID, "member", 1, rb(80)), grant(teamID, "admin", 1, rb(80))),
		"admin not a bool": with(func(_ *user, b J) { b["is_server_admin"] = "yes" }),
	} {
		if r := post(body); r.code != 400 {
			t.Errorf("%s: status = %d, want 400; body %s", name, r.code, r.body)
		}
	}
	// Nothing of the rejected requests was kept.
	if list := e.do("GET", "/v1/admin/users", admin.access, nil).want(200).arr(); len(list) != 3 {
		t.Fatalf("rejected creations left users behind: %v", list)
	}
	if n := len(e.do("GET", "/v1/teams/"+teamID+"/members", admin.access, nil).want(200).arr()); n != 2 {
		t.Fatalf("rejected creations left members behind: %d", n)
	}

	// A server admin can be created too; a pending invite for the email goes away.
	e.invite(admin, "zoe@example.com")
	zoe := newUserData("zoe@example.com")
	body := zoe.createBody()
	body["is_server_admin"] = true
	if got := post(body).want(201).obj(); got["is_server_admin"] != true || len(got["teams"].([]any)) != 1 {
		t.Fatalf("unexpected admin user: %v", got)
	}
	if n := len(e.do("GET", "/v1/admin/invites", admin.access, nil).want(200).arr()); n != 0 {
		t.Fatalf("invite for a created account is still pending (%d)", n)
	}

	// Listing: everybody, by email, without secrets.
	list := e.do("GET", "/v1/admin/users", admin.access, nil).want(200).arr()
	var emails []string
	for _, u := range list {
		u := u.(J)
		emails = append(emails, str(u["email"]))
		if len(u) != 8 || len(u["teams"].([]any)) == 0 {
			t.Fatalf("unexpected listing entry: %v", u)
		}
	}
	if strings.Join(emails, ",") != "admin@example.com,bob@example.com,carol@example.com,zoe@example.com" {
		t.Fatalf("users are not ordered by email: %v", emails)
	}
	if me := list[0].(J); me["user_id"] != admin.id || me["is_server_admin"] != true || me["must_change_password"] != false || me["disabled"] != false {
		t.Fatalf("unexpected entry for the admin: %v", me)
	}
	// carol: personal team first, then the two she created.
	if ct := list[2].(J)["teams"].([]any); len(ct) != 3 || ct[0].(J)["personal"] != true || ct[1].(J)["team_id"] != carolTeam || ct[2].(J)["team_id"] != strangerTeam {
		t.Fatalf("unexpected teams for carol: %v", ct)
	}
}

func TestPasswordChangeGate(t *testing.T) {
	e := newEnv(t)
	admin := e.bootstrap()
	teamID := e.team(admin, nil)
	bob := e.create(admin, "bob@example.com", grant(teamID, "admin", 1, rb(80)))
	bob.adopt(e.login(bob))

	id := newUUID()
	gated := [][2]string{
		{"PUT", "/v1/me/password"}, {"GET", "/v1/me/devices"}, {"DELETE", "/v1/me/devices/" + bob.deviceID},
		{"POST", "/v1/users/lookup"},
		{"POST", "/v1/teams"}, {"DELETE", "/v1/teams/" + teamID},
		{"GET", "/v1/teams/" + teamID + "/members"}, {"POST", "/v1/teams/" + teamID + "/members"},
		{"PATCH", "/v1/teams/" + teamID + "/members/" + admin.id}, {"POST", "/v1/teams/" + teamID + "/rotate-key"},
		{"GET", "/v1/teams/" + teamID + "/changes?since=0"}, {"POST", "/v1/teams/" + teamID + "/changes"},
		{"GET", "/v1/teams/" + bob.personalTeam + "/changes?since=0"}, {"POST", "/v1/teams/" + bob.personalTeam + "/changes"},
		{"GET", "/v1/teams/" + teamID + "/audit"},
		{"GET", "/v1/admin/invites"}, {"POST", "/v1/admin/invites"}, {"DELETE", "/v1/admin/invites/" + id},
		{"GET", "/v1/admin/users"}, {"POST", "/v1/admin/users"}, {"PATCH", "/v1/admin/users/" + id}, {"POST", "/v1/admin/users/" + id + "/reset"},
	}
	check := func(u *user) {
		t.Helper()
		for _, c := range gated {
			e.do(c[0], c[1], u.access, nil).wantErr(403, "password_change_required")
		}
		e.do("GET", "/v1/me", u.access, nil).want(200)
	}
	check(bob)
	// A real request is refused as well, and wrote nothing.
	e.do("POST", "/v1/teams/"+bob.personalTeam+"/changes", bob.access, J{"changes": []J{change(newUUID(), 0, 1, rb(64))}}).
		wantErr(403, "password_change_required")

	// Refreshing keeps working and does not lift the gate.
	tokens := e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": bob.refresh}).want(200).obj()
	bob.access, bob.refresh = str(tokens["access_token"]), str(tokens["refresh_token"])
	check(bob)

	// Being a server admin does not lift it either.
	zoe := newUserData("zoe@example.com")
	body := zoe.createBody()
	body["is_server_admin"] = true
	e.do("POST", "/v1/admin/users", admin.access, body).want(201)
	zoe.adopt(e.login(zoe))
	check(zoe)

	// Signing out is allowed.
	e.do("POST", "/v1/auth/logout", bob.access, nil).want(204)
	e.do("GET", "/v1/me", bob.access, nil).wantErr(401, "invalid_token")

	// After the rekey everything opens up, with nothing written meanwhile.
	bob.adopt(e.login(bob))
	e.rekey(bob)
	for _, c := range [][2]string{{"GET", "/v1/me/devices"}, {"GET", "/v1/teams/" + teamID + "/members"}, {"GET", "/v1/teams/" + teamID + "/audit"}} {
		e.do(c[0], c[1], bob.access, nil).want(200)
	}
	if items, next, _ := e.pull(bob, bob.personalTeam, "since=0"); len(items) != 0 || next != 0 {
		t.Fatalf("a gated push was applied: %v", items)
	}
	e.rekey(zoe)
	e.do("GET", "/v1/admin/users", zoe.access, nil).want(200)
}

func TestRekey(t *testing.T) {
	e := newEnv(t)
	admin := e.bootstrap()
	teamID := e.team(admin, nil)
	otherTeam := e.team(admin, nil)
	bob := e.create(admin, "bob@example.com", grant(teamID, "member", 1, rb(80)))
	bob.adopt(e.login(bob))
	second := e.login(bob)
	secondAccess, secondRefresh := str(second["tokens"].(J)["access_token"]), str(second["tokens"].(J)["refresh_token"])

	fresh := newUserData(bob.email)
	newPersonal, newTeam := rb(80), rb(80)
	valid := func() J {
		return rekeyBody(bob.authKey, fresh, teamKey(bob.personalTeam, 1, newPersonal), teamKey(teamID, 1, newTeam))
	}
	with := func(f func(J)) J { b := valid(); f(b); return b }
	keys := func(k ...J) func(J) { return func(b J) { b["wrapped_keys"] = k } }
	post := func(body J) *resp { return e.do("POST", "/v1/me/rekey", bob.access, body) }

	e.do("POST", "/v1/me/rekey", "", valid()).wantErr(401, "invalid_token")
	post(with(func(b J) { b["current_auth_key"] = e64(rb(32)) })).wantErr(401, "invalid_credentials")
	// The new key is not the current one.
	post(with(func(b J) { b["current_auth_key"] = e64(fresh.authKey) })).wantErr(401, "invalid_credentials")
	for name, f := range map[string]func(J){
		"none":             keys(),
		"personal missing": keys(teamKey(teamID, 1, rb(80))),
		"shared missing":   keys(teamKey(bob.personalTeam, 1, rb(80))),
		"foreign team":     keys(teamKey(bob.personalTeam, 1, rb(80)), teamKey(teamID, 1, rb(80)), teamKey(otherTeam, 1, rb(80))),
		"swapped team":     keys(teamKey(bob.personalTeam, 1, rb(80)), teamKey(otherTeam, 1, rb(80))),
		"unknown team":     keys(teamKey(bob.personalTeam, 1, rb(80)), teamKey(newUUID(), 1, rb(80))),
		"duplicate":        keys(teamKey(bob.personalTeam, 1, rb(80)), teamKey(bob.personalTeam, 1, rb(80))),
		"duplicate extra":  keys(teamKey(bob.personalTeam, 1, rb(80)), teamKey(teamID, 1, rb(80)), teamKey(teamID, 1, rb(80))),
	} {
		if r := post(with(f)); r.code != 409 || str(r.obj()["code"]) != "wrapped_keys_mismatch" {
			t.Errorf("%s: got %d %s, want 409 wrapped_keys_mismatch", name, r.code, r.body)
		}
	}
	post(with(keys(teamKey(bob.personalTeam, 1, rb(80)), teamKey(teamID, 2, rb(80))))).wantErr(409, "key_version_mismatch")
	post(with(keys(teamKey(bob.personalTeam, 2, rb(80)), teamKey(teamID, 1, rb(80))))).wantErr(409, "key_version_mismatch")
	for name, f := range map[string]func(J){
		"short new key":      func(b J) { b["new_auth_key"] = e64(rb(8)) },
		"short current key":  func(b J) { b["current_auth_key"] = e64(rb(8)) },
		"missing recovery":   func(b J) { delete(b, "recovery_auth_key") },
		"bad public key":     func(b J) { b["public_key"] = e64(rb(33)) },
		"empty private key":  func(b J) { b["enc_private_key"] = "" },
		"empty recovery env": func(b J) { b["enc_private_key_recovery"] = "" },
		"weak kdf":           func(b J) { b["kdf"].(J)["memory_kib"] = 1024 },
		"bad team id":        keys(J{"team_id": "x", "key_version": 1, "wrapped_key": e64(rb(80))}),
		"key version 0":      keys(teamKey(bob.personalTeam, 0, rb(80)), teamKey(teamID, 1, rb(80))),
		"empty wrapped key":  keys(teamKey(bob.personalTeam, 1, nil), teamKey(teamID, 1, rb(80))),
	} {
		if r := post(with(f)); r.code != 400 {
			t.Errorf("%s: status = %d, want 400; body %s", name, r.code, r.body)
		}
	}

	// Failed attempts changed nothing.
	me := e.do("GET", "/v1/me", bob.access, nil).want(200).obj()
	if me["must_change_password"] != true || !bytes.Equal(d64(t, me["enc_private_key"]), bob.encPriv) {
		t.Fatalf("a rejected rekey changed the account: %v", me)
	}
	e.do("GET", "/v1/me", secondAccess, nil).want(200)

	// The real thing.
	acc := post(valid()).want(200).obj()
	if acc["must_change_password"] != false || acc["user_id"] != bob.id || acc["email"] != bob.email ||
		!bytes.Equal(d64(t, acc["public_key"]), fresh.pub) || !bytes.Equal(d64(t, acc["enc_private_key"]), fresh.encPriv) ||
		!bytes.Equal(d64(t, acc["kdf"].(J)["salt"]), fresh.salt) {
		t.Fatalf("unexpected account after rekey: %v", acc)
	}
	wantKeys := map[string][]byte{bob.personalTeam: newPersonal, teamID: newTeam}
	teams := acc["teams"].([]any)
	if len(teams) != 2 {
		t.Fatalf("unexpected teams after rekey: %v", teams)
	}
	for _, m := range teams {
		m := m.(J)
		if !bytes.Equal(d64(t, m["wrapped_key"]), wantKeys[str(m["team_id"])]) || num(m["key_version"]) != 1 {
			t.Fatalf("wrapped key was not replaced: %v", m)
		}
	}

	// This device stays signed in and is no longer gated; the other one is out.
	if devices := e.do("GET", "/v1/me/devices", bob.access, nil).want(200).arr(); len(devices) != 1 || devices[0].(J)["device_id"] != bob.deviceID {
		t.Fatalf("unexpected devices after rekey: %v", devices)
	}
	e.do("GET", "/v1/me", secondAccess, nil).wantErr(401, "invalid_token")
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": secondRefresh}).wantErr(401, "invalid_token")
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": bob.refresh}).want(200)

	// Other members see the new public key.
	if found := e.do("POST", "/v1/users/lookup", admin.access, J{"email": bob.email}).want(200).obj(); !bytes.Equal(d64(t, found["public_key"]), fresh.pub) {
		t.Fatal("public key was not replaced")
	}
	if u := e.adminUser(admin, bob.id); u["must_change_password"] != false || !bytes.Equal(d64(t, u["public_key"]), fresh.pub) {
		t.Fatalf("admin listing not updated: %v", u)
	}

	// Old credentials are dead, the new ones work, recovery included.
	e.do("POST", "/v1/auth/login", "", J{"email": bob.email, "auth_key": e64(bob.authKey), "device_name": "x"}).wantErr(401, "invalid_credentials")
	if s := e.login(fresh); s["account"].(J)["must_change_password"] != false {
		t.Fatal("must_change_password came back")
	}
	e.do("POST", "/v1/auth/recover/start", "", J{"email": bob.email, "recovery_auth_key": e64(bob.recoveryKey)}).wantErr(401, "invalid_credentials")
	start := e.do("POST", "/v1/auth/recover/start", "", J{"email": bob.email, "recovery_auth_key": e64(fresh.recoveryKey)}).want(200).obj()
	if !bytes.Equal(d64(t, start["enc_private_key_recovery"]), fresh.encPrivRec) {
		t.Fatal("recovery envelope was not replaced")
	}

	// Any account may rekey, not only those with a temporary password.
	adminOther := e.login(admin)
	e.rekey(admin)
	e.do("GET", "/v1/admin/users", admin.access, nil).want(200)
	e.do("GET", "/v1/me", str(adminOther["tokens"].(J)["access_token"]), nil).wantErr(401, "invalid_token")
}

func TestDisableUser(t *testing.T) {
	e := newEnv(t)
	admin := e.bootstrap()
	bob := e.join(admin, "bob@example.com")
	second := e.login(bob)
	secondAccess, secondRefresh := str(second["tokens"].(J)["access_token"]), str(second["tokens"].(J)["refresh_token"])
	patch := func(as *user, target string, body any) *resp {
		return e.do("PATCH", "/v1/admin/users/"+target, as.access, body)
	}

	patch(admin, newUUID(), J{"disabled": true}).wantErr(404, "user_not_found")
	patch(admin, "nope", J{"disabled": true}).want(400)
	patch(admin, bob.id, J{}).want(400)
	patch(admin, bob.id, J{"disabled": "yes"}).want(400)
	// Nobody changes their own flags, in either direction.
	patch(admin, admin.id, J{"disabled": true}).wantErr(409, "cannot_modify_self")
	patch(admin, admin.id, J{"is_server_admin": false}).wantErr(409, "cannot_modify_self")
	patch(admin, admin.id, J{"disabled": false}).wantErr(409, "cannot_modify_self")
	e.do("GET", "/v1/me", bob.access, nil).want(200)

	got := patch(admin, bob.id, J{"disabled": true}).want(200).obj()
	if len(got) != 8 || got["user_id"] != bob.id || got["disabled"] != true || got["is_server_admin"] != false || len(got["teams"].([]any)) != 1 {
		t.Fatalf("unexpected AdminUser: %v", got)
	}

	// Every session is gone at once.
	e.do("GET", "/v1/me", bob.access, nil).wantErr(401, "invalid_token")
	e.do("GET", "/v1/me", secondAccess, nil).wantErr(401, "invalid_token")
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": bob.refresh}).wantErr(401, "invalid_token")
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": secondRefresh}).wantErr(401, "invalid_token")

	// Only the right key learns that the account is disabled.
	login := func(email string, key []byte) *resp {
		return e.do("POST", "/v1/auth/login", "", J{"email": email, "auth_key": e64(key), "device_name": "x"})
	}
	login(bob.email, bob.authKey).wantErr(403, "account_disabled")
	wrong := login(bob.email, rb(32)).wantErr(401, "invalid_credentials")
	unknown := login("nobody@example.com", rb(32)).wantErr(401, "invalid_credentials")
	if !bytes.Equal(wrong.body, unknown.body) {
		t.Fatalf("a disabled account is distinguishable without its key:\n%s\n%s", wrong.body, unknown.body)
	}
	if kdf := e.do("POST", "/v1/auth/prelogin", "", J{"email": bob.email}).want(200).obj(); !bytes.Equal(d64(t, kdf["salt"]), bob.salt) {
		t.Fatal("prelogin must not change for a disabled account")
	}
	// The recovery key does not get around it.
	e.do("POST", "/v1/auth/recover/start", "", J{"email": bob.email, "recovery_auth_key": e64(bob.recoveryKey)}).wantErr(403, "account_disabled")
	e.do("POST", "/v1/auth/recover/start", "", J{"email": bob.email, "recovery_auth_key": e64(rb(32))}).wantErr(401, "invalid_credentials")
	e.do("POST", "/v1/auth/recover", "", J{"email": bob.email, "recovery_auth_key": e64(bob.recoveryKey), "new_auth_key": e64(rb(32)),
		"kdf": kdfBody(rb(16)), "enc_private_key": e64(rb(301)), "device_name": "x"}).wantErr(403, "account_disabled")
	if n := len(e.adminUser(admin, bob.id)); n != 8 || e.adminUser(admin, bob.id)["disabled"] != true {
		t.Fatal("disabled user must stay listed as disabled")
	}
	// Disabling twice is harmless.
	patch(admin, bob.id, J{"disabled": true}).want(200)

	// Re-enabling only clears the flag: old tokens stay dead, the password works.
	if got := patch(admin, bob.id, J{"disabled": false}).want(200).obj(); got["disabled"] != false {
		t.Fatalf("unexpected AdminUser: %v", got)
	}
	e.do("GET", "/v1/me", bob.access, nil).wantErr(401, "invalid_token")
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": secondRefresh}).wantErr(401, "invalid_token")
	bob.adopt(e.login(bob))
	if me := e.do("GET", "/v1/me", bob.access, nil).want(200).obj(); me["must_change_password"] != false {
		t.Fatalf("re-enabling must not force a password change: %v", me)
	}

	// Server-admin flag: granted and taken away, effective immediately.
	e.do("GET", "/v1/admin/users", bob.access, nil).wantErr(403, "server_admin_required")
	if got := patch(admin, bob.id, J{"is_server_admin": true}).want(200).obj(); got["is_server_admin"] != true || got["disabled"] != false {
		t.Fatalf("unexpected AdminUser: %v", got)
	}
	e.do("GET", "/v1/admin/users", bob.access, nil).want(200)
	patch(bob, bob.id, J{"is_server_admin": false}).wantErr(409, "cannot_modify_self")
	// Both flags at once; a disabled admin is no admin.
	if got := patch(bob, admin.id, J{"is_server_admin": false, "disabled": true}).want(200).obj(); got["is_server_admin"] != false || got["disabled"] != true {
		t.Fatalf("unexpected AdminUser: %v", got)
	}
	e.do("GET", "/v1/admin/users", admin.access, nil).wantErr(401, "invalid_token")
	patch(bob, admin.id, J{"disabled": false}).want(200)
	admin.adopt(e.login(admin))
	e.do("GET", "/v1/admin/users", admin.access, nil).wantErr(403, "server_admin_required")
}

// Through the API an admin can only act on somebody else, so the caller
// always remains. The store still refuses to end up without an enabled
// server admin (two admins acting on each other at the same moment).
func TestLastServerAdminIsKept(t *testing.T) {
	e := newEnv(t)
	admin := e.bootstrap()
	bob := e.join(admin, "bob@example.com")
	ctx := context.Background()
	yes, no := true, false

	for name, p := range map[string]store.UserPatch{
		"disable": {Disabled: &yes}, "demote": {IsServerAdmin: &no}, "both": {Disabled: &yes, IsServerAdmin: &no},
	} {
		_, err := e.st.UpdateUser(ctx, bob.id, admin.id, p)
		var se *store.Error
		if !errors.As(err, &se) || se.Kind != store.KindConflict || se.Code != "last_admin" {
			t.Fatalf("%s the last admin: got %v, want last_admin", name, err)
		}
	}
	// Nothing changed, sessions included.
	if u := e.adminUser(admin, admin.id); u["is_server_admin"] != true || u["disabled"] != false {
		t.Fatalf("the last admin was modified: %v", u)
	}

	// A disabled admin does not count as one.
	e.do("PATCH", "/v1/admin/users/"+bob.id, admin.access, J{"is_server_admin": true, "disabled": true}).want(200)
	if _, err := e.st.UpdateUser(ctx, bob.id, admin.id, store.UserPatch{Disabled: &yes}); err == nil {
		t.Fatal("the only enabled admin was disabled")
	}
	// With a second enabled admin it goes through.
	e.do("PATCH", "/v1/admin/users/"+bob.id, admin.access, J{"disabled": false}).want(200)
	if _, err := e.st.UpdateUser(ctx, bob.id, admin.id, store.UserPatch{IsServerAdmin: &no}); err != nil {
		t.Fatalf("demoting one of two admins: %v", err)
	}
}

func TestResetUser(t *testing.T) {
	e := newEnv(t)
	alice := e.bootstrap()
	bob := e.join(alice, "bob@example.com")
	carol := e.join(alice, "carol@example.com")

	keepTeam := e.team(alice, map[*user]string{bob: "member"})                 // listed: kept, role changes
	dropTeam := e.team(alice, map[*user]string{bob: "admin", carol: "member"}) // not listed: bob leaves
	newTeam := e.team(alice, nil)                                              // listed: bob joins
	soloTeam := e.team(bob, nil)                                               // only bob: goes away
	bobsTeam := e.team(bob, map[*user]string{carol: "member"})                 // bob is its only admin
	e.push(bob, soloTeam, change(newUUID(), 0, 1, rb(64)))

	// Bob's personal team: two live items and a tombstone, head at 4.
	live1, live2, dead := newUUID(), newUUID(), newUUID()
	e.push(bob, bob.personalTeam, change(live1, 0, 1, rb(64)), change(live2, 0, 1, rb(64)), change(dead, 0, 1, rb(64)))
	e.push(bob, bob.personalTeam, change(dead, 1, 1, nil))
	e.push(bob, bob.personalTeam, change(live1, 1, 1, rb(64))) // live1: rev 2, seq 5
	second := e.login(bob)

	fresh := newUserData(bob.email)
	keepKey, newKey := rb(80), rb(80)
	valid := func() J {
		return J{
			"auth_key": e64(fresh.authKey), "kdf": kdfBody(fresh.salt), "public_key": e64(fresh.pub),
			"enc_private_key": e64(fresh.encPriv), "enc_private_key_recovery": e64(fresh.encPrivRec),
			"recovery_auth_key": e64(fresh.recoveryKey),
			"personal_team":     J{"key_version": 2, "wrapped_key": e64(fresh.personalKey)},
			"teams":             []J{grant(keepTeam, "readonly", 1, keepKey), grant(newTeam, "admin", 1, newKey)},
		}
	}
	with := func(f func(J)) J { b := valid(); f(b); return b }
	reset := func(as *user, target string, body J) *resp {
		return e.do("POST", "/v1/admin/users/"+target+"/reset", as.access, body)
	}

	reset(bob, carol.id, valid()).wantErr(403, "server_admin_required")
	reset(alice, alice.id, valid()).wantErr(409, "cannot_modify_self")
	reset(alice, newUUID(), valid()).wantErr(404, "user_not_found")
	reset(alice, "nope", valid()).want(400)
	// bob is the only admin of bobsTeam and carol would be left in it.
	reset(alice, bob.id, valid()).wantErr(409, "last_admin")
	for name, body := range map[string]J{
		"personal key version 1": with(func(b J) { b["personal_team"].(J)["key_version"] = 1 }),
		"no personal key":        with(func(b J) { b["personal_team"].(J)["wrapped_key"] = "" }),
		"short auth key":         with(func(b J) { b["auth_key"] = e64(rb(8)) }),
		"missing recovery":       with(func(b J) { delete(b, "enc_private_key_recovery") }),
		"bad role":               with(func(b J) { b["teams"] = []J{grant(keepTeam, "boss", 1, rb(80))} }),
		"team twice": with(func(b J) {
			b["teams"] = []J{grant(keepTeam, "member", 1, rb(80)), grant(keepTeam, "member", 1, rb(80))}
		}),
	} {
		if r := reset(alice, bob.id, body); r.code != 400 {
			t.Errorf("%s: status = %d, want 400; body %s", name, r.code, r.body)
		}
	}

	// Carol becomes admin of bobsTeam: now it can lose bob.
	e.do("PATCH", "/v1/teams/"+bobsTeam+"/members/"+carol.id, bob.access, J{"role": "admin"}).want(200)
	reset(alice, bob.id, with(func(b J) { b["personal_team"].(J)["key_version"] = 3 })).wantErr(409, "key_version_mismatch")
	reset(alice, bob.id, with(func(b J) { b["teams"] = []J{grant(keepTeam, "member", 2, rb(80))} })).wantErr(409, "key_version_mismatch")
	// Teams alice cannot hand out: not hers, unknown, personal, or one where
	// she is a plain member.
	reset(alice, bob.id, with(func(b J) { b["teams"] = []J{grant(bobsTeam, "member", 1, rb(80))} })).wantErr(404, "not_found")
	reset(alice, bob.id, with(func(b J) { b["teams"] = []J{grant(newUUID(), "member", 1, rb(80))} })).wantErr(404, "not_found")
	reset(alice, bob.id, with(func(b J) { b["teams"] = []J{grant(alice.personalTeam, "member", 1, rb(80))} })).wantErr(403, "personal_team")
	e.do("PATCH", "/v1/teams/"+dropTeam+"/members/"+alice.id, bob.access, J{"role": "member"}).want(200)
	reset(alice, bob.id, with(func(b J) { b["teams"] = []J{grant(dropTeam, "member", 1, rb(80))} })).wantErr(403, "admin_required")
	// With alice demoted, dropping bob from dropTeam would leave it without admin.
	reset(alice, bob.id, valid()).wantErr(409, "last_admin")
	e.do("PATCH", "/v1/teams/"+dropTeam+"/members/"+alice.id, bob.access, J{"role": "admin"}).want(200)

	// Every rejection was atomic: bob is exactly as before.
	me := e.do("GET", "/v1/me", bob.access, nil).want(200).obj()
	if len(me["teams"].([]any)) != 5 || me["must_change_password"] != false || !bytes.Equal(d64(t, me["public_key"]), bob.pub) {
		t.Fatalf("a rejected reset changed the account: %v", me)
	}
	if m := e.membership(bob, bob.personalTeam); num(m["key_version"]) != 1 || num(m["seq"]) != 5 {
		t.Fatalf("a rejected reset touched the personal team: %v", m)
	}
	if m := e.membership(bob, keepTeam); m["role"] != "member" {
		t.Fatalf("a rejected reset touched a membership: %v", m)
	}
	if items, _, _ := e.pull(bob, soloTeam, "since=0"); len(items) != 1 {
		t.Fatalf("a rejected reset touched the solo team: %v", items)
	}
	if e.adminUser(alice, bob.id)["must_change_password"] != false {
		t.Fatal("a rejected reset flagged the account")
	}

	// The real thing.
	got := reset(alice, bob.id, valid()).want(200).obj()
	if len(got) != 8 || got["user_id"] != bob.id || got["must_change_password"] != true || got["disabled"] != false ||
		!bytes.Equal(d64(t, got["public_key"]), fresh.pub) {
		t.Fatalf("unexpected AdminUser: %v", got)
	}
	roles := map[string]string{}
	for _, m := range got["teams"].([]any) {
		roles[str(m.(J)["team_id"])] = str(m.(J)["role"])
	}
	if len(roles) != 3 || roles[bob.personalTeam] != "admin" || roles[keepTeam] != "readonly" || roles[newTeam] != "admin" {
		t.Fatalf("unexpected memberships after reset: %v", got["teams"])
	}
	if pt := got["teams"].([]any)[0].(J); pt["personal"] != true || num(pt["key_version"]) != 2 {
		t.Fatalf("personal team was not re-keyed: %v", pt)
	}

	// All of bob's sessions and old credentials are gone.
	e.do("GET", "/v1/me", bob.access, nil).wantErr(401, "invalid_token")
	e.do("GET", "/v1/me", str(second["tokens"].(J)["access_token"]), nil).wantErr(401, "invalid_token")
	e.do("POST", "/v1/auth/refresh", "", J{"refresh_token": bob.refresh}).wantErr(401, "invalid_token")
	e.do("POST", "/v1/auth/login", "", J{"email": bob.email, "auth_key": e64(bob.authKey), "device_name": "x"}).wantErr(401, "invalid_credentials")
	e.do("POST", "/v1/auth/recover/start", "", J{"email": bob.email, "recovery_auth_key": e64(bob.recoveryKey)}).wantErr(401, "invalid_credentials")

	// The temporary password signs in, flagged, with the new material.
	sess := e.login(fresh)
	fresh.adopt(sess)
	acc := sess["account"].(J)
	if acc["must_change_password"] != true || !bytes.Equal(d64(t, acc["enc_private_key"]), fresh.encPriv) ||
		!bytes.Equal(d64(t, acc["kdf"].(J)["salt"]), fresh.salt) || len(acc["teams"].([]any)) != 3 {
		t.Fatalf("unexpected account after reset: %v", acc)
	}
	if m := e.membership(fresh, bob.personalTeam); num(m["key_version"]) != 2 || num(m["seq"]) != 7 || !bytes.Equal(d64(t, m["wrapped_key"]), fresh.personalKey) {
		t.Fatalf("unexpected personal team after reset: %v", m)
	}
	if m := e.membership(fresh, keepTeam); m["role"] != "readonly" || !bytes.Equal(d64(t, m["wrapped_key"]), keepKey) {
		t.Fatalf("kept membership was not re-wrapped: %v", m)
	}
	if m := e.membership(fresh, newTeam); m["role"] != "admin" || !bytes.Equal(d64(t, m["wrapped_key"]), newKey) {
		t.Fatalf("new membership is wrong: %v", m)
	}
	e.do("GET", "/v1/teams/"+bob.personalTeam+"/changes?since=5", fresh.access, nil).wantErr(403, "password_change_required")
	e.rekey(fresh)

	// Personal team: the live items became tombstones through the change log.
	items, next, more := e.pull(fresh, bob.personalTeam, "since=5")
	if len(items) != 2 || next != 7 || more {
		t.Fatalf("pull after reset: %v next=%d more=%v", items, next, more)
	}
	wantRev := map[string]int64{live2: 2, live1: 3} // in the order of their previous seq
	for i, it := range items {
		wantID := []string{live2, live1}[i]
		if it["id"] != wantID || num(it["rev"]) != wantRev[wantID] || num(it["seq"]) != int64(6+i) || it["deleted"] != true ||
			it["blob"] != "" || num(it["key_version"]) != 2 || it["updated_by"] != alice.id || len(it) != 8 {
			t.Fatalf("item %d is not a proper tombstone: %v", i, it)
		}
	}
	all, _, _ := e.pull(fresh, bob.personalTeam, "since=0")
	if len(all) != 3 || all[0]["id"] != dead || num(all[0]["seq"]) != 4 || num(all[0]["rev"]) != 2 {
		t.Fatalf("unexpected full state (the old tombstone must be untouched): %v", all)
	}
	for _, it := range all {
		if it["deleted"] != true || it["blob"] != "" {
			t.Fatalf("a readable item survived the reset: %v", it)
		}
	}
	// The emptied team works normally with the new key, and only with it.
	if res := e.push(fresh, bob.personalTeam, change(newUUID(), 0, 1, rb(64))); res[0]["status"] != "stale_key" {
		t.Fatalf("old key version accepted: %v", res)
	}
	if res := e.push(fresh, bob.personalTeam, change(live1, 3, 2, rb(64))); res[0]["status"] != "applied" || num(res[0]["item"].(J)["seq"]) != 8 {
		t.Fatalf("push after reset: %v", res)
	}

	// Shared teams.
	e.do("GET", "/v1/teams/"+dropTeam+"/members", fresh.access, nil).wantErr(404, "not_found")
	if n := len(e.do("GET", "/v1/teams/"+dropTeam+"/members", alice.access, nil).want(200).arr()); n != 2 {
		t.Fatalf("dropTeam has %d members, want 2", n)
	}
	if ev := auditActions(e, alice, dropTeam)["member_removed"]; ev == nil || ev["target_user_id"] != bob.id || ev["actor_id"] != alice.id {
		t.Fatalf("removal not audited: %v", ev)
	}
	if members := e.do("GET", "/v1/teams/"+bobsTeam+"/members", carol.access, nil).want(200).arr(); len(members) != 1 || members[0].(J)["user_id"] != carol.id {
		t.Fatalf("unexpected members of bobsTeam: %v", members)
	}
	if ev := auditActions(e, carol, bobsTeam)["member_removed"]; ev == nil || ev["target_user_id"] != bob.id {
		t.Fatalf("removal not audited: %v", ev)
	}
	keepAudit := auditActions(e, alice, keepTeam)
	if ev := keepAudit["role_changed"]; ev == nil || ev["target_user_id"] != bob.id || ev["detail"] != "from=member to=readonly" {
		t.Fatalf("role change not audited: %v", keepAudit)
	}
	if keepAudit["member_removed"] != nil {
		t.Fatalf("a kept membership was audited as removed: %v", keepAudit)
	}
	if ev := auditActions(e, alice, newTeam)["member_added"]; ev == nil || ev["target_user_id"] != bob.id || ev["detail"] != "role=admin" {
		t.Fatalf("addition not audited: %v", ev)
	}
	if members := e.do("GET", "/v1/teams/"+keepTeam+"/members", alice.access, nil).want(200).arr(); len(members) != 2 {
		t.Fatalf("keepTeam lost members: %v", members)
	}
	// The team only bob was in no longer exists: its id is free again.
	e.do("GET", "/v1/teams/"+soloTeam+"/changes?since=0", fresh.access, nil).wantErr(404, "not_found")
	e.do("POST", "/v1/teams", carol.access, J{"id": soloTeam, "wrapped_key": e64(rb(80))}).want(201)
	if items, _, _ := e.pull(carol, soloTeam, "since=0"); len(items) != 0 {
		t.Fatalf("items of the deleted team survived: %v", items)
	}

	// A second reset needs the next key version again, and may drop everything.
	again := newUserData(bob.email)
	body := J{
		"auth_key": e64(again.authKey), "kdf": kdfBody(again.salt), "public_key": e64(again.pub),
		"enc_private_key": e64(again.encPriv), "enc_private_key_recovery": e64(again.encPrivRec),
		"recovery_auth_key": e64(again.recoveryKey),
		"personal_team":     J{"key_version": 2, "wrapped_key": e64(again.personalKey)},
	}
	reset(alice, bob.id, body).wantErr(409, "key_version_mismatch")
	body["personal_team"].(J)["key_version"] = 3
	if got := reset(alice, bob.id, body).want(200).obj(); len(got["teams"].([]any)) != 1 || got["must_change_password"] != true {
		t.Fatalf("unexpected AdminUser after second reset: %v", got)
	}
	e.do("GET", "/v1/me", fresh.access, nil).wantErr(401, "invalid_token")
	// newTeam keeps alice as admin, so bob (admin there too) could leave.
	if n := len(e.do("GET", "/v1/teams/"+newTeam+"/members", alice.access, nil).want(200).arr()); n != 1 {
		t.Fatalf("newTeam has %d members, want 1", n)
	}
}

func TestResetKeepsDisabledFlag(t *testing.T) {
	e := newEnv(t)
	admin := e.bootstrap()
	bob := e.join(admin, "bob@example.com")
	e.do("PATCH", "/v1/admin/users/"+bob.id, admin.access, J{"disabled": true}).want(200)

	fresh := newUserData(bob.email)
	got := e.do("POST", "/v1/admin/users/"+bob.id+"/reset", admin.access, J{
		"auth_key": e64(fresh.authKey), "kdf": kdfBody(fresh.salt), "public_key": e64(fresh.pub),
		"enc_private_key": e64(fresh.encPriv), "enc_private_key_recovery": e64(fresh.encPrivRec),
		"recovery_auth_key": e64(fresh.recoveryKey),
		"personal_team":     J{"key_version": 2, "wrapped_key": e64(fresh.personalKey)},
		"teams":             []J{},
	}).want(200).obj()
	if got["disabled"] != true || got["must_change_password"] != true {
		t.Fatalf("unexpected AdminUser: %v", got)
	}
	e.do("POST", "/v1/auth/login", "", J{"email": bob.email, "auth_key": e64(fresh.authKey), "device_name": "x"}).wantErr(403, "account_disabled")
}

func TestUserAdminRequiresServerAdmin(t *testing.T) {
	e := newEnv(t)
	admin := e.bootstrap()
	bob := e.join(admin, "bob@example.com")
	carol := e.join(admin, "carol@example.com")
	// Being admin of a team is not being admin of the server.
	teamID := e.team(bob, nil)

	target := "/v1/admin/users/" + carol.id
	cases := []struct {
		method, path string
		body         any
	}{
		{"GET", "/v1/admin/users", nil},
		{"POST", "/v1/admin/users", newUserData("new@example.com").createBody(grant(teamID, "member", 1, rb(80)))},
		{"PATCH", target, J{"disabled": true}},
		{"PATCH", target, J{"is_server_admin": true}},
		{"PATCH", "/v1/admin/users/" + bob.id, J{"is_server_admin": true}},
		{"POST", target + "/reset", J{}},
		{"POST", "/v1/admin/users/" + admin.id + "/reset", J{}},
	}
	for _, c := range cases {
		e.do(c.method, c.path, bob.access, c.body).wantErr(403, "server_admin_required")
		e.do(c.method, c.path, "", c.body).wantErr(401, "invalid_token")
	}
	// Nothing happened.
	if list := e.do("GET", "/v1/admin/users", admin.access, nil).want(200).arr(); len(list) != 3 {
		t.Fatalf("a non-admin created a user: %v", list)
	}
	for _, id := range []string{bob.id, carol.id} {
		if u := e.adminUser(admin, id); u["disabled"] != false || u["is_server_admin"] != false {
			t.Fatalf("a non-admin changed a user: %v", u)
		}
	}
	e.do("GET", "/v1/me", carol.access, nil).want(200)
}

func TestUserAdminKeepsSecretsOut(t *testing.T) {
	e := newEnv(t)
	admin := e.bootstrap()
	teamID := e.team(admin, nil)
	mac := func(key []byte) []byte {
		m := hmac.New(sha256.New, e.pepper)
		m.Write(key)
		return m.Sum(nil)
	}
	hashed := func(u *user) {
		t.Helper()
		stored, err := e.st.UserByEmail(context.Background(), u.email)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(stored.AuthHash, mac(u.authKey)) || !bytes.Equal(stored.RecoveryAuthHash, mac(u.recoveryKey)) {
			t.Fatal("stored hashes are not HMAC-SHA256(pepper, key)")
		}
	}

	// Created by an admin.
	temp := e.create(admin, "bob@example.com", grant(teamID, "member", 1, rb(80)))
	hashed(temp)
	temp.adopt(e.login(temp))
	// Rekeyed by the user.
	own := newUserData(temp.email)
	e.do("POST", "/v1/me/rekey", temp.access, rekeyBody(temp.authKey, own, teamKey(temp.personalTeam, 1, rb(80)), teamKey(teamID, 1, rb(80)))).want(200)
	hashed(own)
	e.do("POST", "/v1/me/rekey", temp.access, rekeyBody(rb(32), own, teamKey(temp.personalTeam, 1, rb(80)), teamKey(teamID, 1, rb(80)))).wantErr(401, "invalid_credentials")
	// Disabled, enabled and reset by the admin.
	e.do("PATCH", "/v1/admin/users/"+temp.id, admin.access, J{"disabled": true}).want(200)
	e.do("POST", "/v1/auth/login", "", J{"email": own.email, "auth_key": e64(own.authKey), "device_name": "x"}).wantErr(403, "account_disabled")
	e.do("PATCH", "/v1/admin/users/"+temp.id, admin.access, J{"disabled": false}).want(200)
	again := newUserData(temp.email)
	e.do("POST", "/v1/admin/users/"+temp.id+"/reset", admin.access, J{
		"auth_key": e64(again.authKey), "kdf": kdfBody(again.salt), "public_key": e64(again.pub),
		"enc_private_key": e64(again.encPriv), "enc_private_key_recovery": e64(again.encPrivRec),
		"recovery_auth_key": e64(again.recoveryKey),
		"personal_team":     J{"key_version": 2, "wrapped_key": e64(again.personalKey)},
	}).want(200)
	hashed(again)
	again.adopt(e.login(again))
	e.do("GET", "/v1/admin/users", admin.access, nil).want(200)

	// Responses of the admin endpoints carry no key envelopes.
	listing := string(e.do("GET", "/v1/admin/users", admin.access, nil).want(200).body)
	for _, field := range []string{`"enc_private_key`, `"wrapped_key"`, `"kdf"`, `"auth_`, `"recovery_`} {
		if strings.Contains(listing, field) {
			t.Errorf("admin listing exposes %s: %s", field, listing)
		}
	}

	logs := e.logs.String()
	for _, line := range []string{"/v1/admin/users", "/v1/me/rekey", "/reset", "user created", "user reset", "account rekeyed", "user updated"} {
		if !strings.Contains(logs, line) {
			t.Fatalf("log line %q missing; the leak check below would be vacuous", line)
		}
	}
	secrets := map[string]string{"admin access token": admin.access, "admin refresh token": admin.refresh, "email": temp.email}
	for i, u := range []*user{temp, own, again} {
		n := string(rune('0' + i))
		secrets["auth_key "+n], secrets["recovery_auth_key "+n] = e64(u.authKey), e64(u.recoveryKey)
		secrets["enc_private_key "+n], secrets["public_key "+n] = e64(u.encPriv), e64(u.pub)
	}
	secrets["user access token"], secrets["user refresh token"] = temp.access, temp.refresh
	secrets["user access token after reset"], secrets["user refresh token after reset"] = again.access, again.refresh
	for name, secret := range secrets {
		if secret == "" {
			t.Fatalf("%s is empty; the check would be vacuous", name)
		}
		if strings.Contains(logs, secret) {
			t.Errorf("%s leaked into the logs", name)
		}
	}
}
