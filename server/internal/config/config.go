// Package config loads server settings from the environment.
package config

import (
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// MinPepperBytes is the minimum decoded length of the pepper.
const MinPepperBytes = 32

// MinBootstrapTokenLen is the minimum length of the bootstrap token.
const MinBootstrapTokenLen = 16

// Config holds the server settings.
type Config struct {
	// Listen is the TCP address to serve on, e.g. ":8443".
	Listen string
	// DataDir is where the SQLite database and backups live.
	DataDir string
	// Pepper keys the HMAC applied to auth keys before they are stored. It
	// must never be written to the database or the logs.
	Pepper []byte
	// BootstrapToken lets the first user register. Empty disables it.
	BootstrapToken string
	// TLSCert and TLSKey, when both set, make the server speak HTTPS itself.
	TLSCert string
	TLSKey  string
	// TrustProxy makes the rate limiter honour X-Forwarded-For, and update
	// URLs honour X-Forwarded-Proto.
	TrustProxy bool
	// UpdatesDir holds the app update manifest and artifacts. It is only
	// read, and may not exist.
	UpdatesDir string
}

// FromEnv reads SSHPRO_* variables, applying defaults.
func FromEnv() (Config, error) {
	cfg := Config{
		Listen:         getenv("SSHPRO_LISTEN", "127.0.0.1:8080"),
		DataDir:        getenv("SSHPRO_DATA_DIR", "./data"),
		BootstrapToken: strings.TrimSpace(os.Getenv("SSHPRO_BOOTSTRAP_TOKEN")),
		TLSCert:        os.Getenv("SSHPRO_TLS_CERT"),
		TLSKey:         os.Getenv("SSHPRO_TLS_KEY"),
	}
	if cfg.Listen == "" {
		return Config{}, errors.New("SSHPRO_LISTEN must not be empty")
	}
	if cfg.DataDir == "" {
		return Config{}, errors.New("SSHPRO_DATA_DIR must not be empty")
	}

	// Set but empty means the default too: Compose passes unset variables
	// through as empty strings.
	cfg.UpdatesDir = os.Getenv("SSHPRO_UPDATES_DIR")
	if cfg.UpdatesDir == "" {
		cfg.UpdatesDir = filepath.Join(cfg.DataDir, "updates")
	}

	pepper, err := loadPepper()
	if err != nil {
		return Config{}, err
	}
	cfg.Pepper = pepper

	if cfg.BootstrapToken != "" && len(cfg.BootstrapToken) < MinBootstrapTokenLen {
		return Config{}, fmt.Errorf("SSHPRO_BOOTSTRAP_TOKEN must be at least %d characters", MinBootstrapTokenLen)
	}
	if (cfg.TLSCert == "") != (cfg.TLSKey == "") {
		return Config{}, errors.New("SSHPRO_TLS_CERT and SSHPRO_TLS_KEY must be set together")
	}

	switch strings.ToLower(strings.TrimSpace(os.Getenv("SSHPRO_TRUST_PROXY"))) {
	case "", "0", "false", "no", "off":
	case "1", "true", "yes", "on":
		cfg.TrustProxy = true
	default:
		return Config{}, errors.New("SSHPRO_TRUST_PROXY must be true or false")
	}
	return cfg, nil
}

// TLS reports whether the server terminates TLS itself.
func (c Config) TLS() bool { return c.TLSCert != "" }

func loadPepper() ([]byte, error) {
	raw := os.Getenv("SSHPRO_PEPPER")
	file := os.Getenv("SSHPRO_PEPPER_FILE")
	switch {
	case raw != "" && file != "":
		return nil, errors.New("set only one of SSHPRO_PEPPER and SSHPRO_PEPPER_FILE")
	case raw == "" && file == "":
		return nil, errors.New("SSHPRO_PEPPER or SSHPRO_PEPPER_FILE is required")
	case file != "":
		b, err := os.ReadFile(file)
		if err != nil {
			// The path is not secret; the content never appears in errors.
			return nil, fmt.Errorf("read SSHPRO_PEPPER_FILE: %w", err)
		}
		raw = string(b)
	}
	pepper, err := decodeBase64(strings.TrimSpace(raw))
	if err != nil {
		return nil, errors.New("pepper is not valid base64")
	}
	if len(pepper) < MinPepperBytes {
		return nil, fmt.Errorf("pepper must decode to at least %d bytes", MinPepperBytes)
	}
	return pepper, nil
}

// decodeBase64 accepts standard or URL-safe base64, padded or not.
func decodeBase64(s string) ([]byte, error) {
	s = strings.TrimRight(s, "=")
	if strings.ContainsAny(s, "-_") {
		return base64.RawURLEncoding.DecodeString(s)
	}
	return base64.RawStdEncoding.DecodeString(s)
}

func getenv(key, fallback string) string {
	if v, ok := os.LookupEnv(key); ok {
		return v
	}
	return fallback
}
