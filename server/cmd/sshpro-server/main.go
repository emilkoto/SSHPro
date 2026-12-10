// Command sshpro-server is the self-hosted SSHPro backend.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"sshpro/server/internal/config"
	"sshpro/server/internal/httpapi"
	"sshpro/server/internal/jobs"
	"sshpro/server/internal/store/sqlite"
)

// version is overridden at build time with -ldflags "-X main.version=...".
var version = "dev"

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(log); err != nil {
		log.Error("fatal", "error", err.Error())
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	cfg, err := config.FromEnv()
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	st, err := sqlite.Open(ctx, cfg.DataDir, nil)
	if err != nil {
		return err
	}
	defer st.Close()

	srv := &http.Server{
		Addr: cfg.Listen,
		Handler: httpapi.NewRouter(httpapi.Deps{
			Log: log, Version: version, Store: st,
			Pepper: cfg.Pepper, BootstrapToken: cfg.BootstrapToken, TrustProxy: cfg.TrustProxy,
			UpdatesDir: cfg.UpdatesDir,
		}),
		ReadHeaderTimeout: 10 * time.Second,
		// Generous enough for a rotate-key upload on a slow link. App update
		// downloads outlive WriteTimeout on purpose: that handler moves the
		// write deadline forward as it makes progress.
		ReadTimeout:    120 * time.Second,
		WriteTimeout:   120 * time.Second,
		IdleTimeout:    120 * time.Second,
		MaxHeaderBytes: 16 << 10,
		TLSConfig:      &tls.Config{MinVersion: tls.VersionTLS12},
		// net/http's own messages (TLS handshake noise, etc.) go to the same log.
		ErrorLog: slog.NewLogLogger(log.Handler(), slog.LevelWarn),
	}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		(&jobs.Runner{Store: st, DataDir: cfg.DataDir, Log: log, Now: time.Now}).Run(ctx)
	}()

	serveErr := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", cfg.Listen, "tls", cfg.TLS(), "version", version, "updates_dir", cfg.UpdatesDir)
		if cfg.TLS() {
			serveErr <- srv.ListenAndServeTLS(cfg.TLSCert, cfg.TLSKey)
		} else {
			serveErr <- srv.ListenAndServe()
		}
	}()

	select {
	case err := <-serveErr:
		if !errors.Is(err, http.ErrServerClosed) {
			stop()
			wg.Wait()
			return err
		}
	case <-ctx.Done():
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	err = srv.Shutdown(shutdownCtx)
	wg.Wait()
	log.Info("stopped")
	return err
}
