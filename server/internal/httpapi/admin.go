package httpapi

import (
	"net/http"

	"github.com/google/uuid"

	"sshpro/server/internal/store"
)

var errServerAdminRequired = &apiError{status: http.StatusForbidden, code: "server_admin_required", message: "only server admins can do this"}

type inviteJSON struct {
	InviteID  string   `json:"invite_id"`
	Email     string   `json:"email"`
	CreatedAt jsonTime `json:"created_at"`
	ExpiresAt jsonTime `json:"expires_at"`
	Token     string   `json:"token,omitempty"`
}

func inviteToJSON(inv store.Invite) inviteJSON {
	return inviteJSON{InviteID: inv.ID, Email: inv.Email, CreatedAt: jsonTime(inv.CreatedAt), ExpiresAt: jsonTime(inv.ExpiresAt)}
}

func (a *api) listInvites(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	if !sess.IsServerAdmin {
		return errServerAdminRequired
	}
	invites, err := a.st.ListInvites(r.Context())
	if err != nil {
		return err
	}
	out := make([]inviteJSON, 0, len(invites))
	for _, inv := range invites {
		out = append(out, inviteToJSON(inv))
	}
	writeJSON(w, http.StatusOK, out)
	return nil
}

func (a *api) createInvite(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	if !sess.IsServerAdmin {
		return errServerAdminRequired
	}
	var req struct {
		Email string `json:"email"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	email, err := normEmail(req.Email)
	if err != nil {
		return err
	}
	now := a.now()
	token, hash := newToken()
	inv := store.Invite{
		ID: uuid.NewString(), Email: email, TokenHash: hash, CreatedBy: sess.UserID,
		CreatedAt: now, ExpiresAt: now.Add(InviteTTL),
	}
	if err := a.st.CreateInvite(r.Context(), inv); err != nil {
		return err
	}
	// The token is shown this once; only its hash is stored.
	out := inviteToJSON(inv)
	out.Token = token
	writeJSON(w, http.StatusCreated, out)
	return nil
}

func (a *api) revokeInvite(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	if !sess.IsServerAdmin {
		return errServerAdminRequired
	}
	id, err := validID("invite_id", r.PathValue("invite_id"))
	if err != nil {
		return err
	}
	if err := a.st.DeleteInvite(r.Context(), id); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}
