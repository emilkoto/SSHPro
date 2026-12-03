package httpapi

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"net/http"

	"github.com/google/uuid"

	"sshpro/server/internal/store"
)

// newToken returns a fresh opaque token and the hash to store for it.
func newToken() (string, []byte) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		panic(err) // no entropy: nothing safe to do
	}
	token := b64Strict.EncodeToString(raw)
	return token, hashToken(token)
}

func hashToken(token string) []byte {
	sum := sha256.Sum256([]byte(token))
	return sum[:]
}

// authHash is what is stored instead of an auth key: HMAC-SHA256(pepper, key).
func (a *api) authHash(key []byte) []byte { return hmacSHA256(a.pepper, key) }

// checkAuthKey compares key against a stored hash in constant time. A nil
// stored hash (unknown user) costs the same and always fails.
func (a *api) checkAuthKey(key, stored []byte) bool {
	valid := stored != nil
	if !valid {
		stored = a.dummyHash
	}
	return hmac.Equal(a.authHash(key), stored) && valid
}

type tokensJSON struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	ExpiresIn    int    `json:"expires_in"`
}

type membershipJSON struct {
	TeamID     string `json:"team_id"`
	Personal   bool   `json:"personal"`
	Role       string `json:"role"`
	KeyVersion int64  `json:"key_version"`
	WrappedKey b64    `json:"wrapped_key"`
	Seq        int64  `json:"seq"`
}

func membershipToJSON(m store.Membership) membershipJSON {
	return membershipJSON{TeamID: m.TeamID, Personal: m.Personal, Role: m.Role, KeyVersion: m.KeyVersion, WrappedKey: m.WrappedKey, Seq: m.Seq}
}

type accountJSON struct {
	UserID        string  `json:"user_id"`
	Email         string  `json:"email"`
	IsServerAdmin bool    `json:"is_server_admin"`
	KDF           kdfJSON `json:"kdf"`
	PublicKey     b64     `json:"public_key"`
	EncPrivateKey b64     `json:"enc_private_key"`
	// MustChangePassword: the key material is the temporary one an admin
	// generated; the client has to replace it with POST /v1/me/rekey.
	MustChangePassword bool             `json:"must_change_password"`
	Teams              []membershipJSON `json:"teams"`
}

type sessionJSON struct {
	Tokens   tokensJSON  `json:"tokens"`
	DeviceID string      `json:"device_id"`
	Account  accountJSON `json:"account"`
}

func (a *api) account(ctx context.Context, userID string) (accountJSON, error) {
	u, err := a.st.UserByID(ctx, userID)
	if err != nil {
		return accountJSON{}, err
	}
	ms, err := a.st.Memberships(ctx, userID)
	if err != nil {
		return accountJSON{}, err
	}
	acc := accountJSON{
		UserID: u.ID, Email: u.Email, IsServerAdmin: u.IsServerAdmin, KDF: kdfToJSON(u.KDF),
		PublicKey: u.PublicKey, EncPrivateKey: u.EncPrivateKey, MustChangePassword: u.MustChangePassword,
		Teams: make([]membershipJSON, 0, len(ms)),
	}
	for _, m := range ms {
		acc.Teams = append(acc.Teams, membershipToJSON(m))
	}
	return acc, nil
}

// newDevice mints the tokens of a new device session.
func (a *api) newDevice(name string) (store.NewDevice, tokensJSON) {
	now := a.now()
	access, accessHash := newToken()
	refresh, refreshHash := newToken()
	d := store.NewDevice{
		ID: uuid.NewString(), Name: name,
		AccessHash: accessHash, AccessExpires: now.Add(AccessTTL),
		RefreshHash: refreshHash, RefreshExpires: now.Add(RefreshTTL),
	}
	return d, tokensJSON{AccessToken: access, RefreshToken: refresh, ExpiresIn: int(AccessTTL.Seconds())}
}

func (a *api) writeSession(w http.ResponseWriter, r *http.Request, status int, userID string, d store.NewDevice, t tokensJSON) error {
	acc, err := a.account(r.Context(), userID)
	if err != nil {
		return err
	}
	writeJSON(w, status, sessionJSON{Tokens: t, DeviceID: d.ID, Account: acc})
	return nil
}

// userForAuth loads a user by email; unknown users yield nil, not an error,
// so callers run the same verification path either way.
func (a *api) userForAuth(ctx context.Context, email string) (*store.User, error) {
	u, err := a.st.UserByEmail(ctx, email)
	var se *store.Error
	if errors.As(err, &se) && se.Kind == store.KindNotFound {
		return nil, nil
	}
	return u, err
}

func (a *api) prelogin(w http.ResponseWriter, r *http.Request) error {
	if err := a.limitIP(r, "prelogin", a.lim.Prelogin.IP); err != nil {
		return err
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
	if err := a.limitEmail("prelogin", email, a.lim.Prelogin.Email); err != nil {
		return err
	}
	u, err := a.userForAuth(r.Context(), email)
	if err != nil {
		return err
	}
	// Always computed, so known and unknown emails do the same work.
	out := kdfJSON{
		Algorithm: "argon2id", MemoryKiB: defaultKDFMemoryKiB, Iterations: defaultKDFIterations,
		Parallelism: defaultKDFParallelism, Salt: hmacSHA256(a.fakeSalt, []byte(email))[:defaultSaltLen],
	}
	if u != nil {
		out = kdfToJSON(u.KDF)
	}
	writeJSON(w, http.StatusOK, out)
	return nil
}

func (a *api) register(w http.ResponseWriter, r *http.Request) error {
	if err := a.limitIP(r, "register", a.lim.Register); err != nil {
		return err
	}
	var req struct {
		InviteToken           string  `json:"invite_token"`
		UserID                string  `json:"user_id"`
		Email                 string  `json:"email"`
		AuthKey               b64     `json:"auth_key"`
		KDF                   kdfJSON `json:"kdf"`
		PublicKey             b64     `json:"public_key"`
		EncPrivateKey         b64     `json:"enc_private_key"`
		EncPrivateKeyRecovery b64     `json:"enc_private_key_recovery"`
		RecoveryAuthKey       b64     `json:"recovery_auth_key"`
		PersonalTeam          struct {
			ID         string `json:"id"`
			WrappedKey b64    `json:"wrapped_key"`
		} `json:"personal_team"`
		DeviceName string `json:"device_name"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	if req.InviteToken == "" || len(req.InviteToken) > maxTokenLen {
		return invalidField("invite_token", "required")
	}
	userID, err := validID("user_id", req.UserID)
	if err != nil {
		return err
	}
	email, err := normEmail(req.Email)
	if err != nil {
		return err
	}
	kdf, err := req.KDF.validate()
	if err != nil {
		return err
	}
	teamID, err := validID("personal_team.id", req.PersonalTeam.ID)
	if err != nil {
		return err
	}
	deviceName, err := validDeviceName(req.DeviceName)
	if err != nil {
		return err
	}
	if err := errors.Join(
		checkLen("auth_key", req.AuthKey, minAuthKey, maxAuthKey),
		checkLen("recovery_auth_key", req.RecoveryAuthKey, minAuthKey, maxAuthKey),
		checkLen("public_key", req.PublicKey, publicKeyLen, publicKeyLen),
		checkLen("enc_private_key", req.EncPrivateKey, 1, maxEncPrivKey),
		checkLen("enc_private_key_recovery", req.EncPrivateKeyRecovery, 1, maxEncPrivKey),
		checkLen("personal_team.wrapped_key", req.PersonalTeam.WrappedKey, 1, maxWrappedKey),
	); err != nil {
		return firstAPIError(err)
	}

	tokenHash := sha256.Sum256([]byte(req.InviteToken))
	d, tokens := a.newDevice(deviceName)
	err = a.st.Register(r.Context(), store.RegisterParams{
		User: store.User{
			ID: userID, Email: email,
			AuthHash: a.authHash(req.AuthKey), RecoveryAuthHash: a.authHash(req.RecoveryAuthKey),
			KDF: kdf, PublicKey: req.PublicKey,
			EncPrivateKey: req.EncPrivateKey, EncPrivateKeyRecovery: req.EncPrivateKeyRecovery,
		},
		BootstrapOK:    a.bootstrapO && subtle.ConstantTimeCompare(tokenHash[:], a.bootstrap[:]) == 1,
		InviteHash:     tokenHash[:],
		PersonalTeamID: teamID,
		WrappedKey:     req.PersonalTeam.WrappedKey,
		Device:         d,
	})
	if err != nil {
		return err
	}
	a.log.Info("user registered", "user_id", userID)
	return a.writeSession(w, r, http.StatusCreated, userID, d, tokens)
}

// firstAPIError unwraps the first error of an errors.Join.
func firstAPIError(err error) error {
	if j, ok := err.(interface{ Unwrap() []error }); ok && len(j.Unwrap()) > 0 {
		return j.Unwrap()[0]
	}
	return err
}

func (a *api) login(w http.ResponseWriter, r *http.Request) error {
	if err := a.limitIP(r, "login", a.lim.Login.IP); err != nil {
		return err
	}
	var req struct {
		Email      string `json:"email"`
		AuthKey    b64    `json:"auth_key"`
		DeviceName string `json:"device_name"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	email, err := normEmail(req.Email)
	if err != nil {
		return err
	}
	deviceName, err := validDeviceName(req.DeviceName)
	if err != nil {
		return err
	}
	if err := checkLen("auth_key", req.AuthKey, minAuthKey, maxAuthKey); err != nil {
		return err
	}
	if err := a.limitEmail("login", email, a.lim.Login.Email); err != nil {
		return err
	}
	u, err := a.userForAuth(r.Context(), email)
	if err != nil {
		return err
	}
	var stored []byte
	if u != nil {
		stored = u.AuthHash
	}
	if !a.checkAuthKey(req.AuthKey, stored) {
		return errInvalidCredentials
	}
	// Only someone holding the right key learns that the account is disabled.
	if u.Disabled {
		return errAccountDisabled
	}
	d, tokens := a.newDevice(deviceName)
	if err := a.st.CreateDevice(r.Context(), u.ID, d); err != nil {
		return err
	}
	return a.writeSession(w, r, http.StatusOK, u.ID, d, tokens)
}

func (a *api) refresh(w http.ResponseWriter, r *http.Request) error {
	var req struct {
		RefreshToken string `json:"refresh_token"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	if req.RefreshToken == "" || len(req.RefreshToken) > maxTokenLen {
		return errInvalidToken
	}
	now := a.now()
	access, accessHash := newToken()
	refresh, refreshHash := newToken()
	err := a.st.RotateRefresh(r.Context(), store.RefreshParams{
		OldRefreshHash: hashToken(req.RefreshToken),
		NewRefreshHash: refreshHash,
		NewAccessHash:  accessHash,
		AccessExpires:  now.Add(AccessTTL),
		RefreshExpires: now.Add(RefreshTTL),
	})
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, tokensJSON{AccessToken: access, RefreshToken: refresh, ExpiresIn: int(AccessTTL.Seconds())})
	return nil
}

func (a *api) logout(w http.ResponseWriter, r *http.Request, sess *store.Session) error {
	if err := a.st.DeleteDevice(r.Context(), sess.UserID, sess.DeviceID); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// verifyRecovery checks an email + recovery auth key pair. Any failure is the
// same invalid_credentials error; a disabled account is reported as such only
// once the key has been verified.
func (a *api) verifyRecovery(r *http.Request, rawEmail string, key b64) (*store.User, error) {
	email, err := normEmail(rawEmail)
	if err != nil {
		return nil, err
	}
	if err := checkLen("recovery_auth_key", key, minAuthKey, maxAuthKey); err != nil {
		return nil, err
	}
	if err := a.limitEmail("recover", email, a.lim.Recover.Email); err != nil {
		return nil, err
	}
	u, err := a.userForAuth(r.Context(), email)
	if err != nil {
		return nil, err
	}
	var stored []byte
	if u != nil {
		stored = u.RecoveryAuthHash
	}
	if !a.checkAuthKey(key, stored) {
		return nil, errInvalidCredentials
	}
	if u.Disabled {
		return nil, errAccountDisabled
	}
	return u, nil
}

func (a *api) recoverStart(w http.ResponseWriter, r *http.Request) error {
	if err := a.limitIP(r, "recover", a.lim.Recover.IP); err != nil {
		return err
	}
	var req struct {
		Email           string `json:"email"`
		RecoveryAuthKey b64    `json:"recovery_auth_key"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	u, err := a.verifyRecovery(r, req.Email, req.RecoveryAuthKey)
	if err != nil {
		return err
	}
	writeJSON(w, http.StatusOK, struct {
		UserID                string `json:"user_id"`
		EncPrivateKeyRecovery b64    `json:"enc_private_key_recovery"`
	}{u.ID, u.EncPrivateKeyRecovery})
	return nil
}

func (a *api) recoverAccount(w http.ResponseWriter, r *http.Request) error {
	if err := a.limitIP(r, "recover", a.lim.Recover.IP); err != nil {
		return err
	}
	var req struct {
		Email           string  `json:"email"`
		RecoveryAuthKey b64     `json:"recovery_auth_key"`
		NewAuthKey      b64     `json:"new_auth_key"`
		KDF             kdfJSON `json:"kdf"`
		EncPrivateKey   b64     `json:"enc_private_key"`
		DeviceName      string  `json:"device_name"`
	}
	if err := decode(w, r, a.lim.MaxBody, &req); err != nil {
		return err
	}
	kdf, err := req.KDF.validate()
	if err != nil {
		return err
	}
	deviceName, err := validDeviceName(req.DeviceName)
	if err != nil {
		return err
	}
	if err := checkLen("new_auth_key", req.NewAuthKey, minAuthKey, maxAuthKey); err != nil {
		return err
	}
	if err := checkLen("enc_private_key", req.EncPrivateKey, 1, maxEncPrivKey); err != nil {
		return err
	}
	u, err := a.verifyRecovery(r, req.Email, req.RecoveryAuthKey)
	if err != nil {
		return err
	}
	d, tokens := a.newDevice(deviceName)
	err = a.st.SetPassword(r.Context(), store.PasswordParams{
		UserID: u.ID, AuthHash: a.authHash(req.NewAuthKey), KDF: kdf, EncPrivateKey: req.EncPrivateKey,
		NewDevice: &d, // KeepDeviceID empty: every existing session is revoked
	})
	if err != nil {
		return err
	}
	a.log.Info("account recovered", "user_id", u.ID)
	return a.writeSession(w, r, http.StatusOK, u.ID, d, tokens)
}
