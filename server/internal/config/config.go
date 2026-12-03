// Package config loads server settings from the environment.
package config

import (
	"errors"
	"os"
)

// Config holds the server settings.
type Config struct {
	// Listen is the TCP address to serve on, e.g. ":8443".
	Listen string
	// DataDir is where the SQLite database and backups live.
	DataDir string
}

// FromEnv reads SSHPRO_* variables, applying defaults.
func FromEnv() (Config, error) {
	cfg := Config{
		Listen:  getenv("SSHPRO_LISTEN", "127.0.0.1:8080"),
		DataDir: getenv("SSHPRO_DATA_DIR", "./data"),
	}
	if cfg.Listen == "" {
		return Config{}, errors.New("SSHPRO_LISTEN must not be empty")
	}
	if cfg.DataDir == "" {
		return Config{}, errors.New("SSHPRO_DATA_DIR must not be empty")
	}
	return cfg, nil
}

func getenv(key, fallback string) string {
	if v, ok := os.LookupEnv(key); ok {
		return v
	}
	return fallback
}
