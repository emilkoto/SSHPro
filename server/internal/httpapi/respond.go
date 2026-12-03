package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"

	"sshpro/server/internal/store"
)

// apiError is an error with a defined HTTP representation.
type apiError struct {
	status     int
	code       string
	message    string
	retryAfter int // seconds; only for 429
}

func (e *apiError) Error() string { return e.code }

func badRequest(code, message string) *apiError {
	return &apiError{status: http.StatusBadRequest, code: code, message: message}
}

func invalidField(field, why string) *apiError {
	return badRequest("invalid_request", field+": "+why)
}

var (
	errInvalidCredentials = &apiError{status: http.StatusUnauthorized, code: "invalid_credentials", message: "invalid credentials"}
	errInvalidToken       = &apiError{status: http.StatusUnauthorized, code: "invalid_token", message: "missing, invalid or expired token"}
	// errAccountDisabled is only ever returned after the credentials were
	// verified, so it does not reveal which accounts exist.
	errAccountDisabled        = &apiError{status: http.StatusForbidden, code: "account_disabled", message: messages["account_disabled"]}
	errPasswordChangeRequired = &apiError{status: http.StatusForbidden, code: "password_change_required", message: messages["password_change_required"]}
)

// messages gives the human-readable text for domain error codes.
var messages = map[string]string{
	"not_found":                "not found",
	"user_not_found":           "user not found",
	"member_not_found":         "member not found",
	"device_not_found":         "device not found",
	"invite_not_found":         "invite not found",
	"invalid_invite":           "invalid, used or expired invite",
	"invalid_token":            "missing, invalid or expired token",
	"admin_required":           "only team admins can do this",
	"personal_team":            "not allowed on a personal team",
	"email_taken":              "an account with this email already exists",
	"id_taken":                 "an object with this id already exists",
	"already_member":           "the user is already a member",
	"last_admin":               "at least one admin must remain",
	"key_version_mismatch":     "key_version does not match the team's key version",
	"stale_base_seq":           "base_seq is not the team's current seq; pull and retry",
	"cannot_remove_self":       "the caller cannot remove themselves",
	"remove_members_mismatch":  "remove_members must list current members, once each",
	"wrapped_keys_mismatch":    "wrapped_keys must cover exactly the expected entries, once each",
	"items_mismatch":           "items must cover exactly the team's non-deleted items",
	"cursor_expired":           "cursor is outside the retained history; resync from 0",
	"account_disabled":         "this account is disabled",
	"password_change_required": "the temporary password must be changed first (POST /v1/me/rekey)",
	"cannot_modify_self":       "server admins cannot do this to their own account",
}

func fromStoreError(e *store.Error) *apiError {
	status := http.StatusInternalServerError
	switch e.Kind {
	case store.KindNotFound:
		status = http.StatusNotFound
	case store.KindForbidden:
		status = http.StatusForbidden
	case store.KindConflict:
		status = http.StatusConflict
	case store.KindUnauthorized:
		status = http.StatusUnauthorized
	case store.KindGone:
		status = http.StatusGone
	}
	msg := messages[e.Code]
	if msg == "" {
		msg = e.Code
	}
	return &apiError{status: status, code: e.Code, message: msg}
}

type errorBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// writeError renders err. Anything that is not a known API or domain error
// is logged and reported as an opaque 500.
func (a *api) writeError(w http.ResponseWriter, r *http.Request, err error) {
	var ae *apiError
	var se *store.Error
	switch {
	case errors.As(err, &ae):
	case errors.As(err, &se):
		ae = fromStoreError(se)
	default:
		a.log.Error("request failed", "method", r.Method, "route", r.Pattern, "error", err.Error())
		ae = &apiError{status: http.StatusInternalServerError, code: "internal", message: "internal error"}
	}
	if ae.status == http.StatusUnauthorized && ae.code == "invalid_token" {
		w.Header().Set("WWW-Authenticate", "Bearer")
	}
	if ae.retryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(ae.retryAfter))
	}
	writeJSON(w, ae.status, errorBody{Code: ae.code, Message: ae.message})
}

// decode reads a JSON body of at most max bytes into dst. Error messages
// never echo request content.
func decode(w http.ResponseWriter, r *http.Request, max int64, dst any) error {
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
		return &apiError{status: http.StatusUnsupportedMediaType, code: "unsupported_media_type", message: "Content-Type must be application/json"}
	}
	r.Body = http.MaxBytesReader(w, r.Body, max)
	dec := json.NewDecoder(r.Body)
	err := dec.Decode(dst)
	if err == nil {
		// Exactly one JSON value is allowed.
		if err = dec.Decode(&struct{}{}); err == io.EOF {
			return nil
		}
		if err == nil {
			err = errors.New("trailing data")
		}
	}
	var tooBig *http.MaxBytesError
	if errors.As(err, &tooBig) {
		return &apiError{status: http.StatusRequestEntityTooLarge, code: "body_too_large", message: "request body too large"}
	}
	var fe *fieldError
	if errors.As(err, &fe) {
		return badRequest("invalid_request", fe.msg)
	}
	var te *json.UnmarshalTypeError
	if errors.As(err, &te) && te.Field != "" {
		return invalidField(te.Field, "wrong type")
	}
	return badRequest("invalid_json", "malformed JSON body")
}
