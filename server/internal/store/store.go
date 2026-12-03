// Package store defines the persistence contract of the SSHPro server.
//
// The interface is expressed in domain operations (register, push changes,
// rotate key...) rather than in rows, because each of them must be atomic and
// carries its own authorisation checks. A PostgreSQL implementation only has
// to satisfy Store; see the sqlite subpackage for the reference one.
package store

import (
	"context"
	"fmt"
	"time"
)

// Kind classifies a domain error; the HTTP layer maps it to a status code.
type Kind int

// Error kinds.
const (
	KindNotFound Kind = iota + 1
	KindForbidden
	KindConflict
	KindUnauthorized
	KindGone
)

// Error is a domain error with a stable machine-readable code.
type Error struct {
	Kind Kind
	Code string
}

func (e *Error) Error() string { return fmt.Sprintf("store: %s", e.Code) }

// Constructors for the domain errors.
func NotFound(code string) *Error     { return &Error{KindNotFound, code} }
func Forbidden(code string) *Error    { return &Error{KindForbidden, code} }
func Conflict(code string) *Error     { return &Error{KindConflict, code} }
func Unauthorized(code string) *Error { return &Error{KindUnauthorized, code} }
func Gone(code string) *Error         { return &Error{KindGone, code} }

// Roles.
const (
	RoleAdmin    = "admin"
	RoleMember   = "member"
	RoleReadonly = "readonly"
)

// Change statuses.
const (
	StatusApplied   = "applied"
	StatusConflict  = "conflict"
	StatusStaleKey  = "stale_key"
	StatusForbidden = "forbidden"
)

// Audit actions.
const (
	AuditTeamCreated   = "team_created"
	AuditMemberAdded   = "member_added"
	AuditMemberRemoved = "member_removed"
	AuditRoleChanged   = "role_changed"
	AuditKeyRotated    = "key_rotated"
	AuditTeamDeleted   = "team_deleted"
)

// KDF holds a user's Argon2id parameters.
type KDF struct {
	MemoryKiB   int64
	Iterations  int64
	Parallelism int64
	Salt        []byte
}

// User is an account. AuthHash and RecoveryAuthHash are peppered HMACs, never
// the keys themselves.
type User struct {
	ID                    string
	Email                 string
	IsServerAdmin         bool
	AuthHash              []byte
	RecoveryAuthHash      []byte
	KDF                   KDF
	PublicKey             []byte
	EncPrivateKey         []byte
	EncPrivateKeyRecovery []byte
	// Disabled accounts cannot sign in and hold no sessions.
	Disabled bool
	// MustChangePassword is set while the key material is the one a server
	// admin generated; the user's client replaces it on first login (Rekey).
	MustChangePassword bool
}

// NewDevice describes a device session to create. Hashes are SHA-256 of the
// tokens; the tokens themselves never reach the store.
type NewDevice struct {
	ID             string
	Name           string
	AccessHash     []byte
	AccessExpires  time.Time
	RefreshHash    []byte
	RefreshExpires time.Time
}

// Device is a device with a live session.
type Device struct {
	ID         string
	Name       string
	CreatedAt  time.Time
	LastSeenAt time.Time
}

// Session is the result of resolving an access token.
type Session struct {
	DeviceID           string
	UserID             string
	IsServerAdmin      bool
	MustChangePassword bool
}

// RefreshParams rotates a refresh token.
type RefreshParams struct {
	OldRefreshHash []byte
	NewRefreshHash []byte
	NewAccessHash  []byte
	AccessExpires  time.Time
	RefreshExpires time.Time
}

// RegisterParams creates a user, their personal team and a first device.
type RegisterParams struct {
	User User
	// BootstrapOK says the presented token equals the configured bootstrap
	// token. It is only honoured while there are no users.
	BootstrapOK    bool
	InviteHash     []byte
	PersonalTeamID string
	WrappedKey     []byte
	Device         NewDevice
}

// PasswordParams replaces a user's password-derived material.
type PasswordParams struct {
	UserID        string
	AuthHash      []byte
	KDF           KDF
	EncPrivateKey []byte
	// KeepDeviceID survives the revocation of the user's sessions ("" = none).
	KeepDeviceID string
	// NewDevice, when set, is created after revoking (recovery flow).
	NewDevice *NewDevice
}

// KeyMaterial is everything a client derives for an account: the hashed
// credentials and the opaque key envelopes.
type KeyMaterial struct {
	AuthHash              []byte
	RecoveryAuthHash      []byte
	KDF                   KDF
	PublicKey             []byte
	EncPrivateKey         []byte
	EncPrivateKeyRecovery []byte
}

// TeamGrant is a shared-team membership handed to a user by a server admin,
// with the team key already wrapped for that user.
type TeamGrant struct {
	TeamID     string
	Role       string
	KeyVersion int64
	WrappedKey []byte
}

// TeamKey is a team key wrapped for the user that owns the request.
type TeamKey struct {
	TeamID     string
	KeyVersion int64
	WrappedKey []byte
}

// UserTeam is one membership of a user as server admins see it (no key).
type UserTeam struct {
	TeamID     string
	Personal   bool
	Role       string
	KeyVersion int64
}

// AdminUser is an account as server admins see it.
type AdminUser struct {
	ID                 string
	Email              string
	IsServerAdmin      bool
	Disabled           bool
	MustChangePassword bool
	CreatedAt          time.Time
	PublicKey          []byte
	// Teams holds every membership, personal team first.
	Teams []UserTeam
}

// CreateUserParams creates an account on behalf of a server admin. The user
// starts with MustChangePassword set and without any session.
type CreateUserParams struct {
	// ActorID must be an admin of every team in Teams.
	ActorID        string
	User           User
	PersonalTeamID string
	WrappedKey     []byte
	Teams          []TeamGrant
}

// UserPatch changes account flags; nil fields are left alone.
type UserPatch struct {
	Disabled      *bool
	IsServerAdmin *bool
}

// ResetUserParams replaces an account's key material on behalf of a server
// admin (the user lost both password and recovery key).
type ResetUserParams struct {
	ActorID string
	UserID  string
	Keys    KeyMaterial
	// PersonalKeyVersion must be the personal team's key version plus one.
	PersonalKeyVersion int64
	PersonalWrappedKey []byte
	// Teams are the shared memberships the user keeps or gains; every other
	// shared membership is removed.
	Teams []TeamGrant
}

// RekeyParams replaces all of a user's key material from their own client.
type RekeyParams struct {
	UserID string
	Keys   KeyMaterial
	// WrappedKeys must cover exactly the user's memberships, once each.
	WrappedKeys []TeamKey
	// KeepDeviceID survives the revocation of the user's sessions.
	KeepDeviceID string
}

// Invite is a pending registration invite.
type Invite struct {
	ID        string
	Email     string
	TokenHash []byte
	CreatedBy string
	CreatedAt time.Time
	ExpiresAt time.Time
}

// Membership is a user's view of one of their teams.
type Membership struct {
	TeamID     string
	Personal   bool
	Role       string
	KeyVersion int64
	WrappedKey []byte
	Seq        int64
}

// Member is a team member as seen by the other members.
type Member struct {
	UserID    string
	Email     string
	PublicKey []byte
	Role      string
	AddedAt   time.Time
}

// Item is a synced, encrypted element.
type Item struct {
	ID         string
	Rev        int64
	Seq        int64
	KeyVersion int64
	Deleted    bool
	Blob       []byte
	UpdatedAt  time.Time
	UpdatedBy  string
}

// Change is one pushed write.
type Change struct {
	ChangeID   string
	ID         string
	BaseRev    int64
	KeyVersion int64
	Deleted    bool
	Blob       []byte
}

// ChangeResult is the outcome of one Change.
type ChangeResult struct {
	ChangeID string
	Status   string
	Item     *Item
}

// Page is a pull result.
type Page struct {
	Items      []Item
	NextCursor int64
	HasMore    bool
}

// WrappedKey is a team key wrapped for one member.
type WrappedKey struct {
	UserID string
	Key    []byte
}

// ItemBlob is a re-encrypted item.
type ItemBlob struct {
	ID   string
	Blob []byte
}

// RotateParams is a team key rotation.
type RotateParams struct {
	BaseSeq       int64
	NewKeyVersion int64
	WrappedKeys   []WrappedKey
	RemoveMembers []string
	Items         []ItemBlob
}

// AuditEvent is a membership or key event. It never carries item contents.
type AuditEvent struct {
	ID           string
	At           time.Time
	ActorID      string
	Action       string
	TargetUserID string
	Detail       string
}

// PurgeParams bounds what the periodic cleanup removes.
type PurgeParams struct {
	// TombstonesBefore: deleted items last written before this are removed.
	TombstonesBefore time.Time
	// ChangesBefore: idempotency records older than this are removed.
	ChangesBefore time.Time
}

// Store is everything the server persists.
//
// Team operations take the acting user and enforce authorisation inside the
// same transaction as the write: a non-member gets KindNotFound, a member
// without the needed role gets KindForbidden.
type Store interface {
	Close() error

	// Accounts.
	Register(ctx context.Context, p RegisterParams) error
	UserByEmail(ctx context.Context, email string) (*User, error)
	UserByID(ctx context.Context, id string) (*User, error)
	SetPassword(ctx context.Context, p PasswordParams) error
	Rekey(ctx context.Context, p RekeyParams) error

	// User administration. The caller has already established that the actor
	// is a server admin; team checks happen inside the transaction.
	CreateUser(ctx context.Context, p CreateUserParams) (*AdminUser, error)
	ListUsers(ctx context.Context) ([]AdminUser, error)
	UpdateUser(ctx context.Context, actorID, userID string, patch UserPatch) (*AdminUser, error)
	ResetUser(ctx context.Context, p ResetUserParams) (*AdminUser, error)

	// Sessions.
	CreateDevice(ctx context.Context, userID string, d NewDevice) error
	SessionByAccessHash(ctx context.Context, hash []byte) (*Session, error)
	RotateRefresh(ctx context.Context, p RefreshParams) error
	ListDevices(ctx context.Context, userID string) ([]Device, error)
	DeleteDevice(ctx context.Context, userID, deviceID string) error

	// Invites.
	CreateInvite(ctx context.Context, inv Invite) error
	ListInvites(ctx context.Context) ([]Invite, error)
	DeleteInvite(ctx context.Context, id string) error

	// Teams.
	Memberships(ctx context.Context, userID string) ([]Membership, error)
	CreateTeam(ctx context.Context, actorID, teamID string, wrappedKey []byte) (*Membership, error)
	DeleteTeam(ctx context.Context, actorID, teamID string) error
	ListMembers(ctx context.Context, actorID, teamID string) ([]Member, error)
	AddMember(ctx context.Context, actorID, teamID, userID, role string, keyVersion int64, wrappedKey []byte) (*Member, error)
	UpdateMemberRole(ctx context.Context, actorID, teamID, userID, role string) (*Member, error)
	RotateKey(ctx context.Context, actorID, teamID string, p RotateParams) (*Membership, error)
	ListAudit(ctx context.Context, actorID, teamID string, before time.Time, limit int) ([]AuditEvent, error)

	// Sync.
	// PullChanges returns at most limit items; a page also ends early once
	// its blobs exceed maxBytes (0 = no byte cap).
	PullChanges(ctx context.Context, actorID, teamID string, since int64, limit int, maxBytes int64) (*Page, error)
	PushChanges(ctx context.Context, actorID, teamID string, changes []Change) ([]ChangeResult, error)

	// Maintenance.
	Purge(ctx context.Context, p PurgeParams) error
	Backup(ctx context.Context, destPath string) error
}
