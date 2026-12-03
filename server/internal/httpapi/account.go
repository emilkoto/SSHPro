package httpapi

import (
	"net/http"

	"sshpro/server/internal/store"
)

func (a *api) getMe(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	acc, err := a.account(r.Context(), sess.UserID)
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, acc)
	return nil
}

func (a *api) changePassword(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	var req struct {
		CurrentAuthKey b64     `json:"current_auth_key"`
		NewAuthKey     b64     `json:"new_auth_key"`
		KDF            kdfJSON `json:"kdf"`
		EncPrivateKey  b64     `json:"enc_private_key"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	kdf, err := req.KDF.validate()
	if err != nil {
		return err
	}
	if err := checkLen("current_auth_key", req.CurrentAuthKey, minAuthKey, maxAuthKey); err != nil {
		return err
	}
	if err := checkLen("new_auth_key", req.NewAuthKey, minAuthKey, maxAuthKey); err != nil {
		return err
	}
	if err := checkLen("enc_private_key", req.EncPrivateKey, 1, maxEncPrivKey); err != nil {
		return err
	}
	// The current key is required so a stolen access token alone cannot take
	// over the account; guessing it is throttled like a login.
	u, err := a.st.UserByID(r.Context(), sess.UserID)
	if err != nil {
		return err
	}
	if err := a.limitEmail("login", u.Email, a.lim.Login.Email); err != nil {
		return err
	}
	if !a.checkAuthKey(req.CurrentAuthKey, u.AuthHash) {
		return errInvalidCredentials
	}
	err = a.st.SetPassword(r.Context(), store.PasswordParams{
		UserID: u.ID, AuthHash: a.authHash(req.NewAuthKey), KDF: kdf, EncPrivateKey: req.EncPrivateKey,
		KeepDeviceID: sess.DeviceID,
	})
	if err != nil {
		return err
	}
	a.log.Info("password changed", "user_id", u.ID)
	w.WriteHeader(http.StatusNoContent)
	return nil
}

type deviceJSON struct {
	DeviceID   string   `json:"device_id"`
	Name       string   `json:"name"`
	CreatedAt  jsonTime `json:"created_at"`
	LastSeenAt jsonTime `json:"last_seen_at"`
	Current    bool     `json:"current"`
}

func (a *api) listDevices(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	devices, err := a.st.ListDevices(r.Context(), sess.UserID)
	if err != nil {
		return err
	}
	out := make([]deviceJSON, 0, len(devices))
	for _, d := range devices {
		out = append(out, deviceJSON{
			DeviceID: d.ID, Name: d.Name, CreatedAt: jsonTime(d.CreatedAt),
			LastSeenAt: jsonTime(d.LastSeenAt), Current: d.ID == sess.DeviceID,
		})
	}
	writeJSON(w, http.StatusOK, out)
	return nil
}

func (a *api) revokeDevice(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	id, err := validID("device_id", r.PathValue("device_id"))
	if err != nil {
		return err
	}
	// Scoped to the caller: other users' devices look like they do not exist.
	if err := a.st.DeleteDevice(r.Context(), sess.UserID, id); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

type publicUserJSON struct {
	UserID    string `json:"user_id"`
	Email     string `json:"email"`
	PublicKey b64    `json:"public_key"`
}

func (a *api) lookupUser(w http.ResponseWriter, r *http.Request, _ *store.Session) error {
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
	u, err := a.st.UserByEmail(r.Context(), email)
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, publicUserJSON{UserID: u.ID, Email: u.Email, PublicKey: u.PublicKey})
	return nil
}
