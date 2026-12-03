package httpapi

import (
	"errors"
	"net/http"

	"sshpro/server/internal/store"
)

// keyMaterialJSON is the key material every account carries, as sent by the
// client that generated it. The auth key travels next to it under a name
// that depends on the endpoint.
type keyMaterialJSON struct {
	KDF                   kdfJSON `json:"kdf"`
	PublicKey             b64     `json:"public_key"`
	EncPrivateKey         b64     `json:"enc_private_key"`
	EncPrivateKeyRecovery b64     `json:"enc_private_key_recovery"`
	RecoveryAuthKey       b64     `json:"recovery_auth_key"`
}

// validate checks the material and hashes the keys; authField names authKey
// in error messages.
func (k keyMaterialJSON) validate(a *api, authField string, authKey b64) (store.KeyMaterial, error) {
	kdf, err := k.KDF.validate()
	if err != nil {
		return store.KeyMaterial{}, err
	}
	if err := errors.Join(
		checkLen(authField, authKey, minAuthKey, maxAuthKey),
		checkLen("recovery_auth_key", k.RecoveryAuthKey, minAuthKey, maxAuthKey),
		checkLen("public_key", k.PublicKey, publicKeyLen, publicKeyLen),
		checkLen("enc_private_key", k.EncPrivateKey, 1, maxEncPrivKey),
		checkLen("enc_private_key_recovery", k.EncPrivateKeyRecovery, 1, maxEncPrivKey),
	); err != nil {
		return store.KeyMaterial{}, firstAPIError(err)
	}
	return store.KeyMaterial{
		AuthHash: a.authHash(authKey), RecoveryAuthHash: a.authHash(k.RecoveryAuthKey), KDF: kdf,
		PublicKey: k.PublicKey, EncPrivateKey: k.EncPrivateKey, EncPrivateKeyRecovery: k.EncPrivateKeyRecovery,
	}, nil
}

type teamGrantJSON struct {
	TeamID     string `json:"team_id"`
	Role       string `json:"role"`
	KeyVersion int64  `json:"key_version"`
	WrappedKey b64    `json:"wrapped_key"`
}

// validGrants checks the shared-team memberships of a create or reset.
func validGrants(in []teamGrantJSON) ([]store.TeamGrant, error) {
	out := make([]store.TeamGrant, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, g := range in {
		id, err := validID("teams.team_id", g.TeamID)
		if err != nil {
			return nil, err
		}
		if seen[id] {
			return nil, invalidField("teams", "a team is listed twice")
		}
		seen[id] = true
		if err := validRole(g.Role); err != nil {
			return nil, err
		}
		if g.KeyVersion < 1 {
			return nil, invalidField("teams.key_version", "must be at least 1")
		}
		if err := checkLen("teams.wrapped_key", g.WrappedKey, 1, maxWrappedKey); err != nil {
			return nil, err
		}
		out = append(out, store.TeamGrant{TeamID: id, Role: g.Role, KeyVersion: g.KeyVersion, WrappedKey: g.WrappedKey})
	}
	return out, nil
}

type userTeamJSON struct {
	TeamID     string `json:"team_id"`
	Personal   bool   `json:"personal"`
	Role       string `json:"role"`
	KeyVersion int64  `json:"key_version"`
}

type adminUserJSON struct {
	UserID             string         `json:"user_id"`
	Email              string         `json:"email"`
	IsServerAdmin      bool           `json:"is_server_admin"`
	Disabled           bool           `json:"disabled"`
	MustChangePassword bool           `json:"must_change_password"`
	CreatedAt          jsonTime       `json:"created_at"`
	PublicKey          b64            `json:"public_key"`
	Teams              []userTeamJSON `json:"teams"`
}

func adminUserToJSON(u store.AdminUser) adminUserJSON {
	out := adminUserJSON{
		UserID: u.ID, Email: u.Email, IsServerAdmin: u.IsServerAdmin, Disabled: u.Disabled,
		MustChangePassword: u.MustChangePassword, CreatedAt: jsonTime(u.CreatedAt), PublicKey: u.PublicKey,
		Teams: make([]userTeamJSON, 0, len(u.Teams)),
	}
	for _, t := range u.Teams {
		out.Teams = append(out.Teams, userTeamJSON{TeamID: t.TeamID, Personal: t.Personal, Role: t.Role, KeyVersion: t.KeyVersion})
	}
	return out
}

func (a *api) listUsers(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	if !sess.IsServerAdmin {
		return errServerAdminRequired
	}
	users, err := a.st.ListUsers(r.Context())
	if err != nil {
		return err
	}
	out := make([]adminUserJSON, 0, len(users))
	for _, u := range users {
		out = append(out, adminUserToJSON(u))
	}
	writeJSON(w, http.StatusOK, out)
	return nil
}

// createUser creates an account with a temporary password. The admin's
// client generated all the key material; the user's client replaces it on
// first login (rekey).
func (a *api) createUser(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	if !sess.IsServerAdmin {
		return errServerAdminRequired
	}
	var req struct {
		UserID  string `json:"user_id"`
		Email   string `json:"email"`
		AuthKey b64    `json:"auth_key"`
		keyMaterialJSON
		PersonalTeam struct {
			ID         string `json:"id"`
			WrappedKey b64    `json:"wrapped_key"`
		} `json:"personal_team"`
		IsServerAdmin bool            `json:"is_server_admin"`
		Teams         []teamGrantJSON `json:"teams"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	userID, err := validID("user_id", req.UserID)
	if err != nil {
		return err
	}
	email, err := normEmail(req.Email)
	if err != nil {
		return err
	}
	teamID, err := validID("personal_team.id", req.PersonalTeam.ID)
	if err != nil {
		return err
	}
	keys, err := req.keyMaterialJSON.validate(a, "auth_key", req.AuthKey)
	if err != nil {
		return err
	}
	if err := checkLen("personal_team.wrapped_key", req.PersonalTeam.WrappedKey, 1, maxWrappedKey); err != nil {
		return err
	}
	grants, err := validGrants(req.Teams)
	if err != nil {
		return err
	}
	u, err := a.st.CreateUser(r.Context(), store.CreateUserParams{
		ActorID: sess.UserID,
		User: store.User{
			ID: userID, Email: email, IsServerAdmin: req.IsServerAdmin,
			AuthHash: keys.AuthHash, RecoveryAuthHash: keys.RecoveryAuthHash, KDF: keys.KDF, PublicKey: keys.PublicKey,
			EncPrivateKey: keys.EncPrivateKey, EncPrivateKeyRecovery: keys.EncPrivateKeyRecovery,
		},
		PersonalTeamID: teamID,
		WrappedKey:     req.PersonalTeam.WrappedKey,
		Teams:          grants,
	})
	if err != nil {
		return err
	}
	a.log.Info("user created", "user_id", userID, "by", sess.UserID)
	writeJSON(w, http.StatusCreated, adminUserToJSON(*u))
	return nil
}

func (a *api) updateUser(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	if !sess.IsServerAdmin {
		return errServerAdminRequired
	}
	userID, err := validID("user_id", r.PathValue("user_id"))
	if err != nil {
		return err
	}
	var req struct {
		Disabled      *bool `json:"disabled"`
		IsServerAdmin *bool `json:"is_server_admin"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	if req.Disabled == nil && req.IsServerAdmin == nil {
		return badRequest("invalid_request", "nothing to change: send disabled and/or is_server_admin")
	}
	u, err := a.st.UpdateUser(r.Context(), sess.UserID, userID, store.UserPatch{Disabled: req.Disabled, IsServerAdmin: req.IsServerAdmin})
	if err != nil {
		return err
	}
	a.log.Info("user updated", "user_id", userID, "by", sess.UserID, "disabled", u.Disabled, "is_server_admin", u.IsServerAdmin)
	writeJSON(w, http.StatusOK, adminUserToJSON(*u))
	return nil
}

// resetUser gives an account new key material and a temporary password. The
// old private key is lost, so the personal team is emptied and re-keyed and
// the shared memberships are replaced by the ones listed.
func (a *api) resetUser(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	if !sess.IsServerAdmin {
		return errServerAdminRequired
	}
	userID, err := validID("user_id", r.PathValue("user_id"))
	if err != nil {
		return err
	}
	var req struct {
		AuthKey b64 `json:"auth_key"`
		keyMaterialJSON
		PersonalTeam struct {
			KeyVersion int64 `json:"key_version"`
			WrappedKey b64   `json:"wrapped_key"`
		} `json:"personal_team"`
		Teams []teamGrantJSON `json:"teams"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	keys, err := req.keyMaterialJSON.validate(a, "auth_key", req.AuthKey)
	if err != nil {
		return err
	}
	if req.PersonalTeam.KeyVersion < 2 {
		return invalidField("personal_team.key_version", "must be at least 2")
	}
	if err := checkLen("personal_team.wrapped_key", req.PersonalTeam.WrappedKey, 1, maxWrappedKey); err != nil {
		return err
	}
	grants, err := validGrants(req.Teams)
	if err != nil {
		return err
	}
	u, err := a.st.ResetUser(r.Context(), store.ResetUserParams{
		ActorID: sess.UserID, UserID: userID, Keys: keys,
		PersonalKeyVersion: req.PersonalTeam.KeyVersion, PersonalWrappedKey: req.PersonalTeam.WrappedKey,
		Teams: grants,
	})
	if err != nil {
		return err
	}
	a.log.Info("user reset", "user_id", userID, "by", sess.UserID)
	writeJSON(w, http.StatusOK, adminUserToJSON(*u))
	return nil
}

// rekey replaces all of the caller's key material: new password, new key
// pair, new recovery key and every team key wrapped again. It is how a
// temporary password ends.
func (a *api) rekey(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	var req struct {
		CurrentAuthKey b64 `json:"current_auth_key"`
		NewAuthKey     b64 `json:"new_auth_key"`
		keyMaterialJSON
		WrappedKeys []struct {
			TeamID     string `json:"team_id"`
			KeyVersion int64  `json:"key_version"`
			WrappedKey b64    `json:"wrapped_key"`
		} `json:"wrapped_keys"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	if err := checkLen("current_auth_key", req.CurrentAuthKey, minAuthKey, maxAuthKey); err != nil {
		return err
	}
	keys, err := req.keyMaterialJSON.validate(a, "new_auth_key", req.NewAuthKey)
	if err != nil {
		return err
	}
	wrapped := make([]store.TeamKey, 0, len(req.WrappedKeys))
	for _, wk := range req.WrappedKeys {
		id, err := validID("wrapped_keys.team_id", wk.TeamID)
		if err != nil {
			return err
		}
		if wk.KeyVersion < 1 {
			return invalidField("wrapped_keys.key_version", "must be at least 1")
		}
		if err := checkLen("wrapped_keys.wrapped_key", wk.WrappedKey, 1, maxWrappedKey); err != nil {
			return err
		}
		wrapped = append(wrapped, store.TeamKey{TeamID: id, KeyVersion: wk.KeyVersion, WrappedKey: wk.WrappedKey})
	}
	// Same proof and throttling as a password change.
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
	err = a.st.Rekey(r.Context(), store.RekeyParams{
		UserID: u.ID, Keys: keys, WrappedKeys: wrapped, KeepDeviceID: sess.DeviceID,
	})
	if err != nil {
		return err
	}
	a.log.Info("account rekeyed", "user_id", u.ID)
	acc, err := a.account(r.Context(), u.ID)
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, acc)
	return nil
}
