package httpapi

import (
	"bytes"
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"sshpro/server/internal/store"
)

func TestPushPullHappyPath(t *testing.T) {
	e := newEnv(t)
	alice := e.bootstrap()
	bob := e.join(alice, "bob@example.com")
	teamID := e.team(alice, map[*user]string{bob: "member"})

	if items, next, more := e.pull(bob, teamID, "since=0"); len(items) != 0 || next != 0 || more {
		t.Fatalf("empty team: items=%v next=%d more=%v", items, next, more)
	}

	a, b := newUUID(), newUUID()
	blobA, blobB := rb(256), rb(512)
	res := e.push(alice, teamID, change(a, 0, 1, blobA), change(b, 0, 1, blobB))
	for i, r := range res {
		it := r["item"].(J)
		if r["status"] != "applied" || num(it["rev"]) != 1 || num(it["seq"]) != int64(i+1) || it["updated_by"] != alice.id ||
			num(it["key_version"]) != 1 || it["deleted"] != false {
			t.Fatalf("result %d: %v", i, r)
		}
		if _, err := time.Parse(time.RFC3339, str(it["updated_at"])); err != nil {
			t.Fatalf("updated_at is not RFC 3339: %v", it["updated_at"])
		}
	}

	items, next, more := e.pull(bob, teamID, "since=0")
	if len(items) != 2 || next != 2 || more {
		t.Fatalf("pull: items=%v next=%d more=%v", items, next, more)
	}
	if items[0]["id"] != a || !bytes.Equal(d64(t, items[0]["blob"]), blobA) || items[1]["id"] != b || !bytes.Equal(d64(t, items[1]["blob"]), blobB) {
		t.Fatalf("blobs did not round-trip: %v", items)
	}
	if len(items[0]) != 8 {
		t.Fatalf("item has unexpected fields: %v", items[0])
	}

	// Bob edits a, deletes b; an item changed twice appears once, in its latest state.
	blobA2 := rb(256)
	res = e.push(bob, teamID, change(a, 1, 1, blobA2), change(b, 1, 1, nil))
	if res[0]["status"] != "applied" || num(res[0]["item"].(J)["rev"]) != 2 || num(res[0]["item"].(J)["seq"]) != 3 {
		t.Fatalf("edit: %v", res[0])
	}
	if tomb := res[1]["item"].(J); res[1]["status"] != "applied" || tomb["deleted"] != true || tomb["blob"] != "" || num(tomb["rev"]) != 2 {
		t.Fatalf("delete: %v", res[1])
	}
	items, next, _ = e.pull(alice, teamID, "since=2")
	if len(items) != 2 || next != 4 || items[0]["id"] != a || items[1]["id"] != b || items[1]["deleted"] != true || items[1]["updated_by"] != bob.id {
		t.Fatalf("incremental pull: %v next=%d", items, next)
	}
	if all, _, _ := e.pull(alice, teamID, "since=0"); len(all) != 2 {
		t.Fatalf("full pull must hold each item once: %v", all)
	}
	if items, next, _ = e.pull(alice, teamID, "since=4"); len(items) != 0 || next != 4 {
		t.Fatalf("pull at head: %v next=%d", items, next)
	}

	// Editing a deleted item brings it back.
	if res = e.push(alice, teamID, change(b, 2, 1, rb(64))); res[0]["status"] != "applied" || res[0]["item"].(J)["deleted"] != false {
		t.Fatalf("resurrect: %v", res)
	}

	// /v1/me exposes the head so clients know whether to pull.
	if m := e.membership(bob, teamID); num(m["seq"]) != 5 || num(m["key_version"]) != 1 {
		t.Fatalf("membership head: %v", m)
	}

	// Teams have independent sequences.
	if res = e.push(alice, alice.personalTeam, change(newUUID(), 0, 1, rb(64))); num(res[0]["item"].(J)["seq"]) != 1 {
		t.Fatalf("personal team seq: %v", res)
	}

	// Parameter validation.
	base := "/v1/teams/" + teamID + "/changes"
	for _, q := range []string{"", "?since=-1", "?since=x", "?since=0&limit=0", "?since=0&limit=1001"} {
		e.do("GET", base+q, alice.access, nil).want(400)
	}
	e.do("GET", "/v1/teams/nope/changes?since=0", alice.access, nil).want(400)
}

func TestPushConflictAndIdempotency(t *testing.T) {
	e := newEnv(t)
	alice := e.bootstrap()
	bob := e.join(alice, "bob@example.com")
	teamID := e.team(alice, map[*user]string{bob: "member"})

	id := newUUID()
	e.push(alice, teamID, change(id, 0, 1, rb(64)))

	// Two offline edits of the same revision: first one wins.
	aliceBlob := rb(64)
	aliceEdit, bobEdit := change(id, 1, 1, aliceBlob), change(id, 1, 1, rb(64))
	first := e.push(alice, teamID, aliceEdit)
	if first[0]["status"] != "applied" {
		t.Fatalf("first edit: %v", first)
	}
	second := e.push(bob, teamID, bobEdit)
	cur := second[0]["item"].(J)
	if second[0]["status"] != "conflict" || num(cur["rev"]) != 2 || !bytes.Equal(d64(t, cur["blob"]), aliceBlob) || cur["updated_by"] != alice.id {
		t.Fatalf("want conflict with the server's item, got %v", second)
	}
	// Creating an id that exists, and editing one that does not.
	if res := e.push(bob, teamID, change(id, 0, 1, rb(64))); res[0]["status"] != "conflict" || res[0]["item"] == nil {
		t.Fatalf("create over existing: %v", res)
	}
	if res := e.push(bob, teamID, change(newUUID(), 3, 1, rb(64))); res[0]["status"] != "conflict" || res[0]["item"] != nil {
		t.Fatalf("edit of a missing item: %v", res)
	}
	// A delete that lost against an edit is a conflict too (the edit wins).
	if res := e.push(bob, teamID, change(id, 1, 1, nil)); res[0]["status"] != "conflict" {
		t.Fatalf("stale delete: %v", res)
	}

	// Replaying the applied change returns the original result and writes nothing.
	head := num(e.membership(alice, teamID)["seq"])
	replay := e.push(alice, teamID, aliceEdit)
	if fmt.Sprint(replay[0]) != fmt.Sprint(first[0]) {
		t.Fatalf("replay differs:\n%v\n%v", replay[0], first[0])
	}
	// Even after the item moved on, the replay still reports the original outcome.
	e.push(bob, teamID, change(id, 2, 1, rb(64)))
	replay = e.push(alice, teamID, aliceEdit)
	if fmt.Sprint(replay[0]) != fmt.Sprint(first[0]) {
		t.Fatalf("late replay differs:\n%v\n%v", replay[0], first[0])
	}
	if now := num(e.membership(alice, teamID)["seq"]); now != head+1 {
		t.Fatalf("replays advanced seq: %d -> %d", head, now)
	}
	items, _, _ := e.pull(alice, teamID, "since=0")
	if len(items) != 1 || num(items[0]["rev"]) != 3 {
		t.Fatalf("replays wrote data: %v", items)
	}

	// Changes of one request are independent: a conflict does not block the rest.
	fresh := newUUID()
	res := e.push(bob, teamID, change(id, 1, 1, rb(64)), change(fresh, 0, 1, rb(64)), change(fresh, 1, 1, rb(64)))
	if res[0]["status"] != "conflict" || res[1]["status"] != "applied" || res[2]["status"] != "applied" || num(res[2]["item"].(J)["rev"]) != 2 {
		t.Fatalf("mixed batch: %v", res)
	}

	// A change_id cannot be reused to smuggle a different write.
	reused := change(newUUID(), 0, 1, rb(64))
	reused["change_id"] = aliceEdit["change_id"]
	if res := e.push(alice, teamID, reused); res[0]["status"] != "conflict" {
		t.Fatalf("reused change_id: %v", res)
	}
	if all, _, _ := e.pull(alice, teamID, "since=0"); len(all) != 2 {
		t.Fatalf("reused change_id wrote an item: %v", all)
	}
}

func TestPushStaleKeyAndReadonly(t *testing.T) {
	e := newEnv(t)
	alice := e.bootstrap()
	bob := e.join(alice, "bob@example.com")
	ro := e.join(alice, "ro@example.com")
	teamID := e.team(alice, map[*user]string{bob: "member", ro: "readonly"})

	// Readonly members can read but every write is refused.
	id := newUUID()
	e.push(alice, teamID, change(id, 0, 1, rb(64)))
	if items, _, _ := e.pull(ro, teamID, "since=0"); len(items) != 1 {
		t.Fatalf("readonly member cannot read: %v", items)
	}
	res := e.push(ro, teamID, change(id, 1, 1, rb(64)), change(newUUID(), 0, 1, rb(64)), change(id, 1, 1, nil))
	for _, r := range res {
		if r["status"] != "forbidden" || r["item"] != nil {
			t.Fatalf("readonly push: %v", res)
		}
	}
	if items, _, _ := e.pull(alice, teamID, "since=0"); len(items) != 1 || num(items[0]["rev"]) != 1 {
		t.Fatalf("readonly push wrote data: %v", items)
	}
	// Promotion takes effect immediately.
	e.do("PATCH", "/v1/teams/"+teamID+"/members/"+ro.id, alice.access, J{"role": "member"}).want(200)
	if res := e.push(ro, teamID, change(newUUID(), 0, 1, rb(64))); res[0]["status"] != "applied" {
		t.Fatalf("promoted member: %v", res)
	}

	// After a rotation, writes under the old key version are stale.
	items, _, _ := e.pull(alice, teamID, "since=0")
	var reenc []J
	for _, it := range items {
		reenc = append(reenc, J{"id": it["id"], "blob": e64(rb(64))})
	}
	e.do("POST", "/v1/teams/"+teamID+"/rotate-key", alice.access, J{
		"base_seq": 2, "new_key_version": 2, "remove_members": []string{}, "items": reenc,
		"wrapped_keys": []J{
			{"user_id": alice.id, "wrapped_key": e64(rb(80))}, {"user_id": bob.id, "wrapped_key": e64(rb(80))},
			{"user_id": ro.id, "wrapped_key": e64(rb(80))},
		},
	}).want(200)
	res = e.push(bob, teamID, change(id, 2, 1, rb(64)), change(newUUID(), 0, 1, rb(64)), change(newUUID(), 0, 2, rb(64)))
	if res[0]["status"] != "stale_key" || res[1]["status"] != "stale_key" || res[2]["status"] != "applied" {
		t.Fatalf("after rotation: %v", res)
	}
	// A key version the server has never seen is not accepted either.
	if res := e.push(bob, teamID, change(newUUID(), 0, 3, rb(64))); res[0]["status"] != "stale_key" {
		t.Fatalf("future key version: %v", res)
	}
}

func TestPullPagination(t *testing.T) {
	e := newEnv(t, func(d *Deps) { d.Limits.MaxPullBytes = 1000 })
	alice := e.bootstrap()
	teamID := e.team(alice, nil)

	var changes []J
	for i := 0; i < 25; i++ {
		changes = append(changes, change(newUUID(), 0, 1, rb(32)))
	}
	e.push(alice, teamID, changes...)

	// Walk the log 10 at a time: nothing skipped, nothing duplicated.
	var seen []string
	cursor, pages := int64(0), 0
	for {
		items, next, more := e.pull(alice, teamID, fmt.Sprintf("since=%d&limit=10", cursor))
		pages++
		for _, it := range items {
			if num(it["seq"]) <= cursor {
				t.Fatalf("item at seq %v returned for cursor %d", it["seq"], cursor)
			}
			seen = append(seen, str(it["id"]))
		}
		if len(items) > 0 && next != num(items[len(items)-1]["seq"]) {
			t.Fatalf("next_cursor %d does not match the last item %v", next, items[len(items)-1]["seq"])
		}
		cursor = next
		if !more {
			break
		}
		if len(items) != 10 {
			t.Fatalf("short page with has_more: %d items", len(items))
		}
	}
	if pages != 3 || cursor != 25 || len(seen) != 25 {
		t.Fatalf("pages=%d cursor=%d items=%d", pages, cursor, len(seen))
	}
	for i, c := range changes {
		if seen[i] != c["id"] {
			t.Fatalf("item %d out of order", i)
		}
	}
	// An exact fit reports no more.
	if _, next, more := e.pull(alice, teamID, "since=15&limit=10"); more || next != 25 {
		t.Fatalf("exact page: next=%d more=%v", next, more)
	}

	// Pages are also cut by size, so one response cannot grow without bound.
	big := e.team(alice, nil)
	changes = nil
	for i := 0; i < 5; i++ {
		changes = append(changes, change(newUUID(), 0, 1, rb(600)))
	}
	e.push(alice, big, changes...)
	items, next, more := e.pull(alice, big, "since=0")
	if len(items) != 2 || next != 2 || !more {
		t.Fatalf("size-capped page: %d items next=%d more=%v", len(items), next, more)
	}
}

func TestExpiredCursorGets410(t *testing.T) {
	e := newEnv(t)
	alice := e.bootstrap()
	teamID := e.team(alice, nil)
	base := "/v1/teams/" + teamID + "/changes"
	purge := func() {
		t.Helper()
		cutoff := e.clock.Now().Add(-90 * 24 * time.Hour)
		if err := e.st.Purge(context.Background(), store.PurgeParams{TombstonesBefore: cutoff, ChangesBefore: cutoff}); err != nil {
			t.Fatal(err)
		}
	}

	keep, gone := newUUID(), newUUID()
	e.push(alice, teamID, change(keep, 0, 1, rb(64)), change(gone, 0, 1, rb(64))) // seq 1, 2
	e.push(alice, teamID, change(gone, 1, 1, nil))                                // seq 3 (tombstone)

	// Tombstones are kept for 90 days.
	e.clock.Advance(89 * 24 * time.Hour)
	purge()
	alice.adopt(e.login(alice)) // the old session expired meanwhile
	if items, _, _ := e.pull(alice, teamID, "since=2"); len(items) != 1 || items[0]["deleted"] != true {
		t.Fatalf("tombstone purged too early: %v", items)
	}

	e.push(alice, teamID, change(keep, 1, 1, rb(64))) // seq 4
	e.clock.Advance(2 * 24 * time.Hour)
	purge()
	alice.adopt(e.login(alice))

	// A cursor that has not seen the purged deletion must resync.
	e.do("GET", base+"?since=1", alice.access, nil).wantErr(410, "cursor_expired")
	e.do("GET", base+"?since=2", alice.access, nil).wantErr(410, "cursor_expired")
	// One that had seen it carries on.
	if items, next, _ := e.pull(alice, teamID, "since=3"); len(items) != 1 || next != 4 {
		t.Fatalf("pull past the purge horizon: %v next=%d", items, next)
	}
	// The full resync works and no longer contains the purged item.
	items, next, _ := e.pull(alice, teamID, "since=0")
	if len(items) != 1 || items[0]["id"] != keep || next != 4 {
		t.Fatalf("full resync: %v next=%d", items, next)
	}
	// A cursor ahead of the head (server restored from backup) must resync too.
	e.do("GET", base+"?since=5", alice.access, nil).wantErr(410, "cursor_expired")

	// The purged id can be created again from scratch.
	if res := e.push(alice, teamID, change(gone, 0, 1, rb(64))); res[0]["status"] != "applied" || num(res[0]["item"].(J)["seq"]) != 5 {
		t.Fatalf("recreate purged item: %v", res)
	}
}

func TestConcurrentPushesAreSerialised(t *testing.T) {
	e := newEnv(t)
	alice := e.bootstrap()
	teamID := e.team(alice, nil)
	id := newUUID()
	e.push(alice, teamID, change(id, 0, 1, rb(64)))

	// Many clients edit the same revision at once while others read: exactly
	// one wins, every new item gets its own seq, and nothing errors.
	const n = 16
	statuses := make(chan string, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			body := J{"changes": []J{change(id, 1, 1, rb(64)), change(newUUID(), 0, 1, rb(64))}}
			r := e.do("POST", "/v1/teams/"+teamID+"/changes", alice.access, body)
			if r.code != 200 {
				statuses <- fmt.Sprintf("HTTP %d", r.code)
				return
			}
			statuses <- str(r.obj()["results"].([]any)[0].(J)["status"])
			if r := e.do("GET", "/v1/teams/"+teamID+"/changes?since=0", alice.access, nil); r.code != 200 {
				statuses <- fmt.Sprintf("HTTP %d", r.code)
			}
		}()
	}
	wg.Wait()
	close(statuses)
	count := map[string]int{}
	for s := range statuses {
		count[s]++
	}
	if count["applied"] != 1 || count["conflict"] != n-1 || len(count) != 2 {
		t.Fatalf("outcomes: %v", count)
	}
	items, next, _ := e.pull(alice, teamID, "since=0")
	if len(items) != n+1 || next != n+2 {
		t.Fatalf("%d items, head %d; want %d and %d", len(items), next, n+1, n+2)
	}
	seqs := map[int64]bool{}
	for _, it := range items {
		seqs[num(it["seq"])] = true
	}
	if len(seqs) != len(items) {
		t.Fatal("duplicate seq")
	}
}
