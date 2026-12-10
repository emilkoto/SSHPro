package config

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFromEnv(t *testing.T) {
	good := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("k", 32)))
	file := filepath.Join(t.TempDir(), "pepper")
	if err := os.WriteFile(file, []byte(good+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	vars := []string{"SSHPRO_LISTEN", "SSHPRO_DATA_DIR", "SSHPRO_PEPPER", "SSHPRO_PEPPER_FILE",
		"SSHPRO_BOOTSTRAP_TOKEN", "SSHPRO_TLS_CERT", "SSHPRO_TLS_KEY", "SSHPRO_TRUST_PROXY", "SSHPRO_UPDATES_DIR"}

	cases := []struct {
		name string
		env  map[string]string
		ok   bool
	}{
		{"pepper required", nil, false},
		{"pepper ok", map[string]string{"SSHPRO_PEPPER": good}, true},
		{"pepper url-safe unpadded", map[string]string{"SSHPRO_PEPPER": base64.RawURLEncoding.EncodeToString([]byte(strings.Repeat("\xff", 33)))}, true},
		{"pepper too short", map[string]string{"SSHPRO_PEPPER": base64.StdEncoding.EncodeToString([]byte("short"))}, false},
		{"pepper not base64", map[string]string{"SSHPRO_PEPPER": strings.Repeat("!", 44)}, false},
		{"pepper file", map[string]string{"SSHPRO_PEPPER_FILE": file}, true},
		{"pepper file missing", map[string]string{"SSHPRO_PEPPER_FILE": file + ".nope"}, false},
		{"pepper both", map[string]string{"SSHPRO_PEPPER": good, "SSHPRO_PEPPER_FILE": file}, false},
		{"short bootstrap token", map[string]string{"SSHPRO_PEPPER": good, "SSHPRO_BOOTSTRAP_TOKEN": "short"}, false},
		{"cert without key", map[string]string{"SSHPRO_PEPPER": good, "SSHPRO_TLS_CERT": "/c.pem"}, false},
		{"bad trust proxy", map[string]string{"SSHPRO_PEPPER": good, "SSHPRO_TRUST_PROXY": "maybe"}, false},
		{"updates dir default", map[string]string{"SSHPRO_PEPPER": good, "SSHPRO_DATA_DIR": "/srv/sshpro"}, true},
		{"updates dir empty", map[string]string{"SSHPRO_PEPPER": good, "SSHPRO_DATA_DIR": "/srv/sshpro", "SSHPRO_UPDATES_DIR": ""}, true},
		{"updates dir set", map[string]string{"SSHPRO_PEPPER": good, "SSHPRO_UPDATES_DIR": "/srv/releases"}, true},
		{"everything", map[string]string{"SSHPRO_PEPPER": good, "SSHPRO_BOOTSTRAP_TOKEN": strings.Repeat("t", 32),
			"SSHPRO_TLS_CERT": "/c.pem", "SSHPRO_TLS_KEY": "/k.pem", "SSHPRO_TRUST_PROXY": "true", "SSHPRO_LISTEN": ":8443"}, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			for _, v := range vars {
				t.Setenv(v, "")
				os.Unsetenv(v)
			}
			for k, v := range c.env {
				t.Setenv(k, v)
			}
			cfg, err := FromEnv()
			if (err == nil) != c.ok {
				t.Fatalf("err = %v, want ok=%v", err, c.ok)
			}
			if err != nil {
				if strings.Contains(err.Error(), good) {
					t.Fatal("error message contains the pepper")
				}
				return
			}
			if len(cfg.Pepper) < MinPepperBytes {
				t.Fatalf("pepper has %d bytes", len(cfg.Pepper))
			}
			wantUpdates := map[string]string{"updates dir default": filepath.Join("/srv/sshpro", "updates"),
				"updates dir empty": filepath.Join("/srv/sshpro", "updates"), "updates dir set": "/srv/releases"}
			if want, ok := wantUpdates[c.name]; ok && cfg.UpdatesDir != want {
				t.Fatalf("UpdatesDir = %q, want %q", cfg.UpdatesDir, want)
			}
			if c.name == "everything" && (!cfg.TLS() || !cfg.TrustProxy || cfg.Listen != ":8443") {
				t.Fatalf("unexpected config: listen=%s tls=%v proxy=%v", cfg.Listen, cfg.TLS(), cfg.TrustProxy)
			}
		})
	}
}
