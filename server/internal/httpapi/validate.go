package httpapi

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	"sshpro/server/internal/store"
)

// Size limits (decoded bytes) for the opaque values the server stores.
const (
	minAuthKey    = 16
	maxAuthKey    = 64
	publicKeyLen  = 32 // X25519
	minSalt       = 16
	maxSalt       = 64
	maxWrappedKey = 1024
	maxEncPrivKey = 4096
	maxEmailLen   = 254
	maxDeviceName = 100
	maxTokenLen   = 512
)

// Accepted KDF parameters. The lower bounds come from the contract; the upper
// bounds mirror what clients accept (docs/crypto.md §1), so the server never
// stores parameters a client would later refuse.
const (
	minKDFMemoryKiB   = 19456
	maxKDFMemoryKiB   = 1024 * 1024
	minKDFIterations  = 2
	maxKDFIterations  = 16
	minKDFParallelism = 1
	maxKDFParallelism = 16
)

// Default KDF parameters (docs/crypto.md §1), used for fake prelogin answers.
const (
	defaultKDFMemoryKiB   = 64 * 1024
	defaultKDFIterations  = 3
	defaultKDFParallelism = 4
	defaultSaltLen        = 16
)

// fieldError is a decoding error that is safe to show to the client.
type fieldError struct{ msg string }

func (e *fieldError) Error() string { return e.msg }

var b64Strict = base64.RawURLEncoding.Strict()

// b64 is binary data carried as base64url without padding.
type b64 []byte

func (b b64) MarshalJSON() ([]byte, error) {
	return json.Marshal(b64Strict.EncodeToString(b))
}

func (b *b64) UnmarshalJSON(data []byte) error {
	var s string
	if err := json.Unmarshal(data, &s); err != nil {
		return &fieldError{"binary values must be base64url strings"}
	}
	out, err := b64Strict.DecodeString(s)
	if err != nil {
		return &fieldError{"binary values must be base64url without padding"}
	}
	*b = out
	return nil
}

// checkLen validates the decoded size of a binary field.
func checkLen(field string, v []byte, min, max int) error {
	if len(v) < min || len(v) > max {
		if min == max {
			return invalidField(field, "wrong length")
		}
		return invalidField(field, "length out of range")
	}
	return nil
}

// normEmail trims and lowercases an email and checks its shape. It is not a
// deliverability check: the server never sends mail.
func normEmail(s string) (string, error) {
	e := strings.ToLower(strings.TrimSpace(s))
	bad := invalidField("email", "not a valid email address")
	if e == "" || len(e) > maxEmailLen || !utf8.ValidString(e) {
		return "", bad
	}
	at := strings.LastIndexByte(e, '@')
	if at <= 0 || at == len(e)-1 || strings.Count(e, "@") != 1 {
		return "", bad
	}
	for _, r := range e {
		if unicode.IsSpace(r) || unicode.IsControl(r) || strings.ContainsRune(`<>(),;:"\`, r) {
			return "", bad
		}
	}
	return e, nil
}

// validID checks a UUID and returns its canonical lowercase form.
func validID(field, s string) (string, error) {
	u, err := uuid.Parse(s)
	if err != nil || len(s) != 36 {
		return "", invalidField(field, "not a UUID")
	}
	return u.String(), nil
}

func validRole(role string) error {
	switch role {
	case store.RoleAdmin, store.RoleMember, store.RoleReadonly:
		return nil
	}
	return invalidField("role", "must be admin, member or readonly")
}

func validDeviceName(s string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" || utf8.RuneCountInString(s) > maxDeviceName || !utf8.ValidString(s) {
		return "", invalidField("device_name", "must be 1 to 100 characters")
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return "", invalidField("device_name", "must not contain control characters")
		}
	}
	return s, nil
}

type kdfJSON struct {
	Algorithm   string `json:"algorithm"`
	MemoryKiB   int64  `json:"memory_kib"`
	Iterations  int64  `json:"iterations"`
	Parallelism int64  `json:"parallelism"`
	Salt        b64    `json:"salt"`
}

func (k kdfJSON) validate() (store.KDF, error) {
	switch {
	case k.Algorithm != "argon2id":
		return store.KDF{}, invalidField("kdf.algorithm", "must be argon2id")
	case k.MemoryKiB < minKDFMemoryKiB || k.MemoryKiB > maxKDFMemoryKiB:
		return store.KDF{}, invalidField("kdf.memory_kib", "out of range")
	case k.Iterations < minKDFIterations || k.Iterations > maxKDFIterations:
		return store.KDF{}, invalidField("kdf.iterations", "out of range")
	case k.Parallelism < minKDFParallelism || k.Parallelism > maxKDFParallelism:
		return store.KDF{}, invalidField("kdf.parallelism", "out of range")
	}
	if err := checkLen("kdf.salt", k.Salt, minSalt, maxSalt); err != nil {
		return store.KDF{}, err
	}
	return store.KDF{MemoryKiB: k.MemoryKiB, Iterations: k.Iterations, Parallelism: k.Parallelism, Salt: k.Salt}, nil
}

func kdfToJSON(k store.KDF) kdfJSON {
	return kdfJSON{Algorithm: "argon2id", MemoryKiB: k.MemoryKiB, Iterations: k.Iterations, Parallelism: k.Parallelism, Salt: k.Salt}
}

// jsonTime renders timestamps as RFC 3339 UTC with milliseconds.
type jsonTime time.Time

func (t jsonTime) MarshalJSON() ([]byte, error) {
	return json.Marshal(time.Time(t).UTC().Format("2006-01-02T15:04:05.000Z"))
}
