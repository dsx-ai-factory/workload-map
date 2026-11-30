// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package tlskeypair serves a TLS certificate and key read from files that can
// be replaced while the process runs.
package tlskeypair

import (
	"crypto/sha256"
	"crypto/tls"
	"fmt"
	"log/slog"
	"os"
	"sync"
)

// Reloader rereads its certificate and key files on every Certificate call.
// It switches to a new pair only once both files hold it, so a writer that
// replaces one file before the other never breaks a handshake.
type Reloader struct {
	certFile string
	keyFile  string
	log      *slog.Logger

	mu   sync.Mutex
	cert *tls.Certificate
	// sums identifies the file contents cert was parsed from, so unchanged
	// files are not parsed again.
	sums [2][sha256.Size]byte
	// failure is the last reason the files were not loaded. It is logged once,
	// not on every handshake that meets it.
	failure string
}

// New loads the pair once and fails when the files do not hold a usable pair.
func New(certFile, keyFile string) (*Reloader, error) {
	r := &Reloader{certFile: certFile, keyFile: keyFile, log: slog.Default()}
	if err := r.reload(); err != nil {
		return nil, err
	}
	return r, nil
}

// Certificate returns the pair the files hold, or the last pair that loaded
// while they do not hold a usable one.
func (r *Reloader) Certificate() *tls.Certificate {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := r.reload(); err != nil && err.Error() != r.failure {
		r.failure = err.Error()
		r.log.Warn("keeping the last loaded TLS certificate", "certFile", r.certFile, "keyFile", r.keyFile, "error", err)
	}
	return r.cert
}

func (r *Reloader) reload() error {
	certPEM, err := os.ReadFile(r.certFile)
	if err != nil {
		return fmt.Errorf("read certificate: %w", err)
	}
	keyPEM, err := os.ReadFile(r.keyFile)
	if err != nil {
		return fmt.Errorf("read key: %w", err)
	}
	sums := [2][sha256.Size]byte{sha256.Sum256(certPEM), sha256.Sum256(keyPEM)}
	if r.cert != nil && sums == r.sums {
		r.failure = ""
		return nil
	}
	cert, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return fmt.Errorf("parse key pair %s and %s: %w", r.certFile, r.keyFile, err)
	}
	if r.cert != nil {
		r.log.Info("loaded a renewed TLS certificate", "certFile", r.certFile, "keyFile", r.keyFile)
	}
	r.cert, r.sums, r.failure = &cert, sums, ""
	return nil
}
