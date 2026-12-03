package httpapi

import (
	"bytes"
	"net/url"
	"testing"
	"time"
)

func TestTeamLifecycleAndRoles(t *testing.T) {
	e := newEnv(t)
	alice := e.bootstrap()
	bob := e.join(alice, "bob@example.com")
	carol := e.join(alice, "carol@example.com")

	teamID, aliceKey := newUUID(), rb(80)
	m := e.do("POST", "/v1/teams", alice.access, J{"id": teamID, "wrapped_key": e64(aliceKey)}).want(201).obj()
	if m["team_id"] != teamID || m["personal"] != false || m["role"] != "admin" || num(m["key_version"]) != 1 ||
		num(m["seq"]) != 0 || !bytes.Equal(d64(t, m["wrapped_key"]), aliceKey) {
		t.Fatalf("unexpected membership: %v", m)
	}
	e.do("POST", "/v1/teams", bob.access, J{"id": teamID, "wrapped_key": e64(rb(80))}).wantErr(409, "id_taken")
	e.do("POST", "/v1/teams", alice.access, J{"id": "nope", "wrapped_key": e64(rb(80))}).want(400)

	// Looking up the public key of the user to add.
	found := e.do("POST", "/v1/users/lookup", alice.access, J{"email": " BOB@example.com"}).want(200).obj()
	if found["user_id"] != bob.id || !bytes.Equal(d64(t, found["public_key"]), bob.pub) || len(found) != 3 {
		t.Fatalf("unexpected lookup result: %v", found)
	}
	e.do("POST", "/v1/users/lookup", alice.access, J{"email": "ghost@example.com"}).wantErr(404, "user_not_found")

	// Adding members.
	add := func(as *user, target string, role string, kv int) *resp {
		return e.do("POST", "/v1/teams/"+teamID+"/members", as.access,
			J{"user_id": target, "role": role, "key_version": kv, "wrapped_key": e64(rb(80))})
	}
	add(alice, newUUID(), "member", 1).wantErr(404, "user_not_found")
	add(alice, bob.id, "owner", 1).want(400)
	add(alice, bob.id, "member", 2).wantErr(409, "key_version_mismatch")
	added := add(alice, bob.id, "member", 1).want(201).obj()
	if added["user_id"] != bob.id || added["email"] != bob.email || added["role"] != "member" ||
		!bytes.Equal(d64(t, added["public_key"]), bob.pub) || str(added["added_at"]) == "" {
		t.Fatalf("unexpected member: %v", added)
	}
	add(alice, bob.id, "member", 1).wantErr(409, "already_member")
	add(bob, carol.id, "member", 1).wantErr(403, "admin_required")
	add(alice, carol.id, "readonly", 1).want(201)

	if e.membership(bob, teamID)["role"] != "member" {
		t.Fatal("bob's /v1/me does not list the team")
	}
	members := e.do("GET", "/v1/teams/"+teamID+"/members", carol.access, nil).want(200).arr()
	if len(members) != 3 {
		t.Fatalf("want 3 members, got %v", members)
	}

	// Role changes.
	role := func(as *user, target, role string) *resp {
		return e.do("PATCH", "/v1/teams/"+teamID+"/members/"+target, as.access, J{"role": role})
	}
	role(bob, carol.id, "member").wantErr(403, "admin_required")
	role(alice, newUUID(), "member").wantErr(404, "member_not_found")
	role(alice, carol.id, "boss").want(400)
	if got := role(alice, carol.id, "member").want(200).obj(); got["role"] != "member" || got["user_id"] != carol.id {
		t.Fatalf("unexpected member after role change: %v", got)
	}

	// The last admin cannot be demoted, by anyone including themselves.
	role(alice, alice.id, "member").wantErr(409, "last_admin")
	if e.membership(alice, teamID)["role"] != "admin" {
		t.Fatal("alice lost admin")
	}
	role(alice, bob.id, "admin").want(200)
	role(bob, alice.id, "readonly").want(200) // fine: bob is still admin
	role(bob, bob.id, "member").wantErr(409, "last_admin")
	role(alice, bob.id, "member").wantErr(403, "admin_required")
	role(bob, alice.id, "admin").want(200)

	// Audit: admins only, newest first, no item contents.
	e.do("GET", "/v1/teams/"+teamID+"/audit", carol.access, nil).wantErr(403, "admin_required")
	events := e.do("GET", "/v1/teams/"+teamID+"/audit", alice.access, nil).want(200).arr()
	var actions []string
	for _, ev := range events {
		ev := ev.(J)
		actions = append(actions, str(ev["action"]))
		if str(ev["id"]) == "" || str(ev["actor_id"]) == "" {
			t.Fatalf("incomplete audit event: %v", ev)
		}
		if _, err := time.Parse(time.RFC3339, str(ev["at"])); err != nil {
			t.Fatalf("audit at is not RFC 3339: %v", ev["at"])
		}
	}
	want := []string{"role_changed", "role_changed", "role_changed", "role_changed", "member_added", "member_added", "team_created"}
	if len(actions) != len(want) {
		t.Fatalf("audit actions = %v, want %v", actions, want)
	}
	for i := range want {
		if actions[i] != want[i] {
			t.Fatalf("audit actions = %v, want %v", actions, want)
		}
	}
	last := events[len(events)-1].(J)
	if last["actor_id"] != alice.id || last["target_user_id"] != nil {
		t.Fatalf("unexpected team_created event: %v", last)
	}
	if first := events[0].(J); first["target_user_id"] != alice.id || first["actor_id"] != bob.id || first["detail"] != "from=readonly to=admin" {
		t.Fatalf("unexpected role_changed event: %v", first)
	}
	if got := e.do("GET", "/v1/teams/"+teamID+"/audit?limit=2", alice.access, nil).want(200).arr(); len(got) != 2 {
		t.Fatalf("limit ignored: %d events", len(got))
	}
	before := url.QueryEscape(e.clock.Now().Add(-time.Hour).Format(time.RFC3339))
	if got := e.do("GET", "/v1/teams/"+teamID+"/audit?before="+before, alice.access, nil).want(200).arr(); len(got) != 0 {
		t.Fatalf("before ignored: %d events", len(got))
	}
	e.do("GET", "/v1/teams/"+teamID+"/audit?limit=201", alice.access, nil).want(400)
	e.do("GET", "/v1/teams/"+teamID+"/audit?before=yesterday", alice.access, nil).want(400)

	// Deleting: admins only.
	e.do("DELETE", "/v1/teams/"+teamID, carol.access, nil).wantErr(403, "admin_required")
	e.do("DELETE", "/v1/teams/"+teamID, alice.access, nil).want(204)
	e.do("DELETE", "/v1/teams/"+teamID, alice.access, nil).wantErr(404, "not_found")
	if e.membership(bob, teamID) != nil {
		t.Fatal("deleted team still listed")
	}
}

func TestNonMemberGets404(t *testing.T) {
	e := newEnv(t)
	alice := e.bootstrap()
	bob := e.join(alice, "bob@example.com")
	outsider := e.join(alice, "mallory@example.com")
	teamID := e.team(alice, map[*user]string{bob: "member"})
	e.push(alice, teamID, change(newUUID(), 0, 1, rb(64)))

	base := "/v1/teams/" + teamID
	rotate := J{"base_seq": 1, "new_key_version": 2, "wrapped_keys": []J{}, "remove_members": []string{}, "items": []J{}}
	cases := []struct {
		method, path string
		body         any
	}{
		{"DELETE", base, nil},
		{"GET", base + "/members", nil},
		{"POST", base + "/members", J{"user_id": outsider.id, "role": "admin", "key_version": 1, "wrapped_key": e64(rb(80))}},
		{"PATCH", base + "/members/" + bob.id, J{"role": "readonly"}},
		{"POST", base + "/rotate-key", rotate},
		{"GET", base + "/changes?since=0", nil},
		{"POST", base + "/changes", J{"changes": []J{change(newUUID(), 0, 1, rb(64))}}},
		{"GET", base + "/audit", nil},
	}
	for _, c := range cases {
		// An existing team the caller is not in looks exactly like a missing one.
		got := e.do(c.method, c.path, outsider.access, c.body).wantErr(404, "not_found")
		missing := e.do(c.method, "/v1/teams/"+newUUID()+c.path[len(base):], outsider.access, c.body).wantErr(404, "not_found")
		if !bytes.Equal(got.body, missing.body) {
			t.Errorf("%s %s: non-member response differs from missing team", c.method, c.path)
		}
	}
	// Nothing happened.
	if items, _, _ := e.pull(alice, teamID, "since=0"); len(items) != 1 {
		t.Fatalf("outsider changed the team: %v", items)
	}
	if n := len(e.do("GET", base+"/members", alice.access, nil).want(200).arr()); n != 2 {
		t.Fatalf("outsider changed the membership: %d members", n)
	}
	// The same goes for someone else's personal team.
	e.do("GET", "/v1/teams/"+alice.personalTeam+"/changes?since=0", bob.access, nil).wantErr(404, "not_found")
}

func TestPersonalTeamRestrictions(t *testing.T) {
	e := newEnv(t)
	alice := e.bootstrap()
	bob := e.join(alice, "bob@example.com")
	pt := "/v1/teams/" + alice.personalTeam

	e.do("DELETE", pt, alice.access, nil).wantErr(403, "personal_team")
	e.do("POST", pt+"/members", alice.access,
		J{"user_id": bob.id, "role": "member", "key_version": 1, "wrapped_key": e64(rb(80))}).wantErr(403, "personal_team")
	e.do("PATCH", pt+"/members/"+alice.id, alice.access, J{"role": "readonly"}).wantErr(403, "personal_team")

	// It still syncs and its key can be rotated by its owner.
	item := newUUID()
	if res := e.push(alice, alice.personalTeam, change(item, 0, 1, rb(64))); res[0]["status"] != "applied" {
		t.Fatalf("push to personal team: %v", res)
	}
	newKey := rb(80)
	m := e.do("POST", pt+"/rotate-key", alice.access, J{
		"base_seq": 1, "new_key_version": 2, "remove_members": []string{},
		"wrapped_keys": []J{{"user_id": alice.id, "wrapped_key": e64(newKey)}},
		"items":        []J{{"id": item, "blob": e64(rb(64))}},
	}).want(200).obj()
	if m["personal"] != true || num(m["key_version"]) != 2 || !bytes.Equal(d64(t, m["wrapped_key"]), newKey) {
		t.Fatalf("unexpected membership after rotation: %v", m)
	}
	if len(e.do("GET", pt+"/members", alice.access, nil).want(200).arr()) != 1 {
		t.Fatal("personal team must have exactly one member")
	}
}

func TestRotateKeyRemovesMember(t *testing.T) {
	e := newEnv(t)
	alice := e.bootstrap()
	bob := e.join(alice, "bob@example.com")
	carol := e.join(alice, "carol@example.com")
	teamID := e.team(alice, map[*user]string{bob: "member", carol: "member"})
	base := "/v1/teams/" + teamID

	keep1, keep2, gone := newUUID(), newUUID(), newUUID()
	e.push(bob, teamID, change(keep1, 0, 1, rb(64)), change(keep2, 0, 1, rb(64)), change(gone, 0, 1, rb(64)))
	e.push(carol, teamID, change(gone, 1, 1, nil)) // tombstone, seq 4
	_, bobCursor, _ := e.pull(bob, teamID, "since=0")
	if bobCursor != 4 {
		t.Fatalf("cursor = %d, want 4", bobCursor)
	}

	aliceKey, bobKey := rb(80), rb(80)
	blob1, blob2 := rb(64), rb(64)
	valid := func() J {
		return J{
			"base_seq": 4, "new_key_version": 2, "remove_members": []string{carol.id},
			"wrapped_keys": []J{{"user_id": alice.id, "wrapped_key": e64(aliceKey)}, {"user_id": bob.id, "wrapped_key": e64(bobKey)}},
			"items":        []J{{"id": keep1, "blob": e64(blob1)}, {"id": keep2, "blob": e64(blob2)}},
		}
	}
	with := func(f func(J)) J { b := valid(); f(b); return b }
	wk := func(u *user) J { return J{"user_id": u.id, "wrapped_key": e64(rb(80))} }

	rejections := []struct {
		name string
		body J
		code string
	}{
		{"stale base_seq", with(func(b J) { b["base_seq"] = 3 }), "stale_base_seq"},
		{"future base_seq", with(func(b J) { b["base_seq"] = 5 }), "stale_base_seq"},
		{"skipped key version", with(func(b J) { b["new_key_version"] = 3 }), "key_version_mismatch"},
		{"missing wrapped key", with(func(b J) { b["wrapped_keys"] = []J{wk(alice)} }), "wrapped_keys_mismatch"},
		{"key for removed member", with(func(b J) { b["wrapped_keys"] = []J{wk(alice), wk(bob), wk(carol)} }), "wrapped_keys_mismatch"},
		{"key for outsider", with(func(b J) { b["wrapped_keys"] = []J{wk(alice), {"user_id": newUUID(), "wrapped_key": e64(rb(80))}} }), "wrapped_keys_mismatch"},
		{"duplicate wrapped key", with(func(b J) { b["wrapped_keys"] = []J{wk(alice), wk(alice)} }), "wrapped_keys_mismatch"},
		{"missing item", with(func(b J) { b["items"] = []J{{"id": keep1, "blob": e64(rb(64))}} }), "items_mismatch"},
		{"tombstone included", with(func(b J) {
			b["items"] = append(b["items"].([]J), J{"id": gone, "blob": e64(rb(64))})
		}), "items_mismatch"},
		{"unknown item", with(func(b J) {
			b["items"] = []J{{"id": keep1, "blob": e64(rb(64))}, {"id": newUUID(), "blob": e64(rb(64))}}
		}), "items_mismatch"},
		{"duplicate item", with(func(b J) {
			b["items"] = []J{{"id": keep1, "blob": e64(rb(64))}, {"id": keep1, "blob": e64(rb(64))}}
		}), "items_mismatch"},
		{"removing a non-member", with(func(b J) { b["remove_members"] = []string{newUUID()} }), "remove_members_mismatch"},
		{"removing twice", with(func(b J) { b["remove_members"] = []string{carol.id, carol.id} }), "remove_members_mismatch"},
		{"removing self", with(func(b J) {
			b["remove_members"] = []string{alice.id}
			b["wrapped_keys"] = []J{wk(bob), wk(carol)}
		}), "cannot_remove_self"},
	}
	for _, c := range rejections {
		e.do("POST", base+"/rotate-key", alice.access, c.body).wantErr(409, c.code)
	}
	e.do("POST", base+"/rotate-key", bob.access, valid()).wantErr(403, "admin_required")
	e.do("POST", base+"/rotate-key", alice.access, with(func(b J) { b["new_key_version"] = 1 })).want(400)
	e.do("POST", base+"/rotate-key", alice.access, with(func(b J) {
		b["items"] = []J{{"id": keep1, "blob": ""}, {"id": keep2, "blob": e64(rb(64))}}
	})).want(400)

	// Rejections are atomic: nothing moved.
	if m := e.membership(carol, teamID); m == nil || num(m["key_version"]) != 1 || num(m["seq"]) != 4 {
		t.Fatalf("a rejected rotation changed the team: %v", m)
	}
	if items, _, _ := e.pull(bob, teamID, "since=4"); len(items) != 0 {
		t.Fatalf("a rejected rotation wrote items: %v", items)
	}

	// The real thing.
	m := e.do("POST", base+"/rotate-key", alice.access, valid()).want(200).obj()
	if m["team_id"] != teamID || m["role"] != "admin" || num(m["key_version"]) != 2 || num(m["seq"]) != 6 ||
		!bytes.Equal(d64(t, m["wrapped_key"]), aliceKey) {
		t.Fatalf("unexpected membership: %v", m)
	}

	// The removed member is out, everywhere.
	if e.membership(carol, teamID) != nil {
		t.Fatal("removed member still lists the team")
	}
	e.do("GET", base+"/changes?since=0", carol.access, nil).wantErr(404, "not_found")
	e.do("GET", base+"/members", carol.access, nil).wantErr(404, "not_found")
	e.do("POST", base+"/changes", carol.access, J{"changes": []J{change(keep1, 2, 2, rb(64))}}).wantErr(404, "not_found")
	if n := len(e.do("GET", base+"/members", bob.access, nil).want(200).arr()); n != 2 {
		t.Fatalf("want 2 members left, got %d", n)
	}

	// The others get the new key and see the re-encrypted items as ordinary changes.
	bm := e.membership(bob, teamID)
	if num(bm["key_version"]) != 2 || num(bm["seq"]) != 6 || !bytes.Equal(d64(t, bm["wrapped_key"]), bobKey) {
		t.Fatalf("bob's membership was not updated: %v", bm)
	}
	items, next, more := e.pull(bob, teamID, "since=4")
	if len(items) != 2 || next != 6 || more {
		t.Fatalf("pull after rotation: %v next=%d more=%v", items, next, more)
	}
	wantBlobs := map[string][]byte{keep1: blob1, keep2: blob2}
	for i, it := range items {
		if num(it["rev"]) != 2 || num(it["seq"]) != int64(5+i) || num(it["key_version"]) != 2 || it["deleted"] != false ||
			it["updated_by"] != alice.id || !bytes.Equal(d64(t, it["blob"]), wantBlobs[str(it["id"])]) {
			t.Fatalf("item not re-encrypted as expected: %v", it)
		}
	}
	// The tombstone is untouched.
	all, _, _ := e.pull(bob, teamID, "since=0")
	if len(all) != 3 || all[0]["id"] != gone || all[0]["deleted"] != true || num(all[0]["seq"]) != 4 {
		t.Fatalf("unexpected full state: %v", all)
	}

	// A pending change encrypted with the old key is refused until re-encrypted.
	stale := change(keep1, 2, 1, rb(64))
	if res := e.push(bob, teamID, stale); res[0]["status"] != "stale_key" || res[0]["item"] != nil {
		t.Fatalf("want stale_key, got %v", res)
	}
	stale["key_version"] = 2 // same change_id, re-encrypted
	if res := e.push(bob, teamID, stale); res[0]["status"] != "applied" || num(res[0]["item"].(J)["rev"]) != 3 {
		t.Fatalf("want applied after re-encrypting, got %v", res)
	}

	// Replaying the rotation fails: the base moved.
	e.do("POST", base+"/rotate-key", alice.access, valid()).wantErr(409, "stale_base_seq")

	// Audit trail.
	events := e.do("GET", base+"/audit", alice.access, nil).want(200).arr()
	seen := map[string]J{}
	for _, ev := range events {
		seen[str(ev.(J)["action"])] = ev.(J)
	}
	if seen["key_rotated"] == nil || seen["member_removed"] == nil || seen["member_removed"]["target_user_id"] != carol.id {
		t.Fatalf("rotation not audited: %v", events)
	}

	// A removed member can be invited back with the current key.
	e.do("POST", base+"/members", alice.access,
		J{"user_id": carol.id, "role": "readonly", "key_version": 1, "wrapped_key": e64(rb(80))}).wantErr(409, "key_version_mismatch")
	e.do("POST", base+"/members", alice.access,
		J{"user_id": carol.id, "role": "readonly", "key_version": 2, "wrapped_key": e64(rb(80))}).want(201)
}
