package httpapi

import (
	"net/http"
	"strconv"
	"time"

	"sshpro/server/internal/store"
)

type memberJSON struct {
	publicUserJSON
	Role    string   `json:"role"`
	AddedAt jsonTime `json:"added_at"`
}

func memberToJSON(m store.Member) memberJSON {
	return memberJSON{
		publicUserJSON: publicUserJSON{UserID: m.UserID, Email: m.Email, PublicKey: m.PublicKey},
		Role:           m.Role, AddedAt: jsonTime(m.AddedAt),
	}
}

func teamID(r *http.Request) (string, error) {
	return validID("team_id", r.PathValue("team_id"))
}

func (a *api) createTeam(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	var req struct {
		ID         string `json:"id"`
		WrappedKey b64    `json:"wrapped_key"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	id, err := validID("id", req.ID)
	if err != nil {
		return err
	}
	if err := checkLen("wrapped_key", req.WrappedKey, 1, maxWrappedKey); err != nil {
		return err
	}
	m, err := a.st.CreateTeam(r.Context(), sess.UserID, id, req.WrappedKey)
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusCreated, membershipToJSON(*m))
	return nil
}

func (a *api) deleteTeam(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	id, err := teamID(r)
	if err != nil {
		return err
	}
	if err := a.st.DeleteTeam(r.Context(), sess.UserID, id); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (a *api) listMembers(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	id, err := teamID(r)
	if err != nil {
		return err
	}
	members, err := a.st.ListMembers(r.Context(), sess.UserID, id)
	if err != nil {
		return err
	}
	out := make([]memberJSON, 0, len(members))
	for _, m := range members {
		out = append(out, memberToJSON(m))
	}
	writeJSON(w, http.StatusOK, out)
	return nil
}

func (a *api) addMember(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	id, err := teamID(r)
	if err != nil {
		return err
	}
	var req struct {
		UserID     string `json:"user_id"`
		Role       string `json:"role"`
		KeyVersion int64  `json:"key_version"`
		WrappedKey b64    `json:"wrapped_key"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	userID, err := validID("user_id", req.UserID)
	if err != nil {
		return err
	}
	if err := validRole(req.Role); err != nil {
		return err
	}
	if req.KeyVersion < 1 {
		return invalidField("key_version", "must be at least 1")
	}
	if err := checkLen("wrapped_key", req.WrappedKey, 1, maxWrappedKey); err != nil {
		return err
	}
	m, err := a.st.AddMember(r.Context(), sess.UserID, id, userID, req.Role, req.KeyVersion, req.WrappedKey)
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusCreated, memberToJSON(*m))
	return nil
}

func (a *api) updateMemberRole(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	id, err := teamID(r)
	if err != nil {
		return err
	}
	userID, err := validID("user_id", r.PathValue("user_id"))
	if err != nil {
		return err
	}
	var req struct {
		Role string `json:"role"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	if err := validRole(req.Role); err != nil {
		return err
	}
	m, err := a.st.UpdateMemberRole(r.Context(), sess.UserID, id, userID, req.Role)
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, memberToJSON(*m))
	return nil
}

func (a *api) rotateKey(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	id, err := teamID(r)
	if err != nil {
		return err
	}
	var req struct {
		BaseSeq       int64 `json:"base_seq"`
		NewKeyVersion int64 `json:"new_key_version"`
		WrappedKeys   []struct {
			UserID     string `json:"user_id"`
			WrappedKey b64    `json:"wrapped_key"`
		} `json:"wrapped_keys"`
		RemoveMembers []string `json:"remove_members"`
		Items         []struct {
			ID   string `json:"id"`
			Blob b64    `json:"blob"`
		} `json:"items"`
	}
	if err := decode(w, r, a.lim.MaxRotateBody, &req); err != nil {
		return err
	}
	if req.BaseSeq < 0 {
		return invalidField("base_seq", "must not be negative")
	}
	if req.NewKeyVersion < 2 {
		return invalidField("new_key_version", "must be at least 2")
	}
	p := store.RotateParams{
		BaseSeq: req.BaseSeq, NewKeyVersion: req.NewKeyVersion,
		WrappedKeys:   make([]store.WrappedKey, 0, len(req.WrappedKeys)),
		RemoveMembers: make([]string, 0, len(req.RemoveMembers)),
		Items:         make([]store.ItemBlob, 0, len(req.Items)),
	}
	for _, wk := range req.WrappedKeys {
		uid, err := validID("wrapped_keys.user_id", wk.UserID)
		if err != nil {
			return err
		}
		if err := checkLen("wrapped_keys.wrapped_key", wk.WrappedKey, 1, maxWrappedKey); err != nil {
			return err
		}
		p.WrappedKeys = append(p.WrappedKeys, store.WrappedKey{UserID: uid, Key: wk.WrappedKey})
	}
	for _, raw := range req.RemoveMembers {
		uid, err := validID("remove_members", raw)
		if err != nil {
			return err
		}
		p.RemoveMembers = append(p.RemoveMembers, uid)
	}
	for _, it := range req.Items {
		itemID, err := validID("items.id", it.ID)
		if err != nil {
			return err
		}
		if err := checkLen("items.blob", it.Blob, 1, a.lim.MaxBlob); err != nil {
			return err
		}
		p.Items = append(p.Items, store.ItemBlob{ID: itemID, Blob: it.Blob})
	}
	m, err := a.st.RotateKey(r.Context(), sess.UserID, id, p)
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, membershipToJSON(*m))
	return nil
}

type auditJSON struct {
	ID           string   `json:"id"`
	At           jsonTime `json:"at"`
	ActorID      string   `json:"actor_id"`
	Action       string   `json:"action"`
	TargetUserID string   `json:"target_user_id,omitempty"`
	Detail       string   `json:"detail,omitempty"`
}

func (a *api) listAudit(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	id, err := teamID(r)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	var before time.Time
	if raw := q.Get("before"); raw != "" {
		if before, err = time.Parse(time.RFC3339, raw); err != nil {
			return invalidField("before", "must be an RFC 3339 date-time")
		}
	}
	limit, err := intParam(q.Get("limit"), 50, 1, 200, "limit")
	if err != nil {
		return err
	}
	events, err := a.st.ListAudit(r.Context(), sess.UserID, id, before, int(limit))
	if err != nil {
		return err
	}
	out := make([]auditJSON, 0, len(events))
	for _, e := range events {
		out = append(out, auditJSON{
			ID: e.ID, At: jsonTime(e.At), ActorID: e.ActorID, Action: e.Action,
			TargetUserID: e.TargetUserID, Detail: e.Detail,
		})
	}
	writeJSON(w, http.StatusOK, out)
	return nil
}

// intParam parses an optional integer query parameter within [min, max].
func intParam(raw string, def, min, max int64, name string) (int64, error) {
	if raw == "" {
		return def, nil
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || v < min || v > max {
		return 0, invalidField(name, "out of range")
	}
	return v, nil
}
