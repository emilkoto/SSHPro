package httpapi

import (
	"math"
	"net/http"

	"sshpro/server/internal/store"
)

// maxChanges is the contract's cap on changes per push.
const maxChanges = 500

type itemJSON struct {
	ID         string   `json:"id"`
	Rev        int64    `json:"rev"`
	Seq        int64    `json:"seq"`
	KeyVersion int64    `json:"key_version"`
	Deleted    bool     `json:"deleted"`
	Blob       b64      `json:"blob"`
	UpdatedAt  jsonTime `json:"updated_at"`
	UpdatedBy  string   `json:"updated_by"`
}

func itemToJSON(it store.Item) itemJSON {
	return itemJSON{
		ID: it.ID, Rev: it.Rev, Seq: it.Seq, KeyVersion: it.KeyVersion, Deleted: it.Deleted,
		Blob: it.Blob, UpdatedAt: jsonTime(it.UpdatedAt), UpdatedBy: it.UpdatedBy,
	}
}

func (a *api) pullChanges(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	id, err := teamID(r)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	if !q.Has("since") {
		return invalidField("since", "required")
	}
	since, err := intParam(q.Get("since"), -1, 0, math.MaxInt64, "since")
	if err != nil {
		return err
	}
	limit, err := intParam(q.Get("limit"), 500, 1, 1000, "limit")
	if err != nil {
		return err
	}
	page, err := a.st.PullChanges(r.Context(), sess.UserID, id, since, int(limit), a.lim.MaxPullBytes)
	if err != nil {
		return err
	}
	out := struct {
		Items      []itemJSON `json:"items"`
		NextCursor int64      `json:"next_cursor"`
		HasMore    bool       `json:"has_more"`
	}{Items: make([]itemJSON, 0, len(page.Items)), NextCursor: page.NextCursor, HasMore: page.HasMore}
	for _, it := range page.Items {
		out.Items = append(out.Items, itemToJSON(it))
	}
	writeJSON(w, http.StatusOK, out)
	return nil
}

func (a *api) pushChanges(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	id, err := teamID(r)
	if err != nil {
		return err
	}
	var req struct {
		Changes []struct {
			ChangeID   string `json:"change_id"`
			ID         string `json:"id"`
			BaseRev    int64  `json:"base_rev"`
			KeyVersion int64  `json:"key_version"`
			Deleted    bool   `json:"deleted"`
			Blob       b64    `json:"blob"`
		} `json:"changes"`
	}
	if err := decode(w, r, a.lim.MaxPushBody, &req); err != nil {
		return err
	}
	if len(req.Changes) > maxChanges {
		return invalidField("changes", "at most 500 changes per request")
	}
	changes := make([]store.Change, 0, len(req.Changes))
	for _, c := range req.Changes {
		changeID, err := validID("changes.change_id", c.ChangeID)
		if err != nil {
			return err
		}
		itemID, err := validID("changes.id", c.ID)
		if err != nil {
			return err
		}
		switch {
		case c.BaseRev < 0:
			return invalidField("changes.base_rev", "must not be negative")
		case c.KeyVersion < 1:
			return invalidField("changes.key_version", "must be at least 1")
		case len(c.Blob) > a.lim.MaxBlob:
			return invalidField("changes.blob", "too large")
		case c.Deleted && len(c.Blob) != 0:
			return invalidField("changes.blob", "must be empty when deleted")
		case !c.Deleted && len(c.Blob) == 0:
			return invalidField("changes.blob", "must not be empty")
		}
		changes = append(changes, store.Change{
			ChangeID: changeID, ID: itemID, BaseRev: c.BaseRev,
			KeyVersion: c.KeyVersion, Deleted: c.Deleted, Blob: c.Blob,
		})
	}
	results, err := a.st.PushChanges(r.Context(), sess.UserID, id, changes)
	if err != nil {
		return err
	}
	type resultJSON struct {
		ChangeID string    `json:"change_id"`
		Status   string    `json:"status"`
		Item     *itemJSON `json:"item,omitempty"`
	}
	out := struct {
		Results []resultJSON `json:"results"`
	}{Results: make([]resultJSON, 0, len(results))}
	for _, res := range results {
		rj := resultJSON{ChangeID: res.ChangeID, Status: res.Status}
		if res.Item != nil {
			it := itemToJSON(*res.Item)
			rj.Item = &it
		}
		out.Results = append(out.Results, rj)
	}
	writeJSON(w, http.StatusOK, out)
	return nil
}
