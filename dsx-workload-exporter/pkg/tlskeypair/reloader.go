// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package tlskeypair serves a TLS certificate and key read from files that can
// be replaced while the process runs.
package tlskeypair

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"log/slog"
	"os"
	"sync"
	"time"
)

// Reloader rereads its certificate and key files on every Certificate call.
// It switches to a new pair only once both files hold it and its certificate
// is valid, so a writer that replaces one file before the other, or installs a
// certificate ahead of its start time, never breaks a handshake.
type Reloader struct {
	certFile string
	keyFile  string
	log      *slog.Logger
	// now and parse are replaced in tests.
	now   func() time.Time
	parse func(certPEM, keyPEM []byte) (tls.Certificate, error)

	mu sync.Mutex
	// cert is the pair served, parsed from file contents with digests sums.
	cert *tls.Certificate
	sums digests
	// pending is a pair the files hold whose certificate is not valid yet. It
	// replaces cert once it is, if the files still hold it then.
	pending     *tls.Certificate
	pendingFrom time.Time
	pendingSums digests
	// failed is the error for file contents with digests failedSums, so contents
	// that do not parse are parsed again only once a file changes.
	failed     error
	failedSums digests
	// noted is the last reason logged for not serving the files, so each reason
	// is logged once, not on every handshake that meets it.
	noted string
}

// digests identifies the contents of the certificate and key files.
type digests [2][sha256.Size]byte

// New loads the pair once and fails when the files do not hold a usable pair.
// The first pair is served even before its certificate is valid: there is no
// earlier one to keep.
func New(certFile, keyFile string) (*Reloader, error) {
	r := &Reloader{certFile: certFile, keyFile: keyFile, log: slog.Default(), now: time.Now, parse: tls.X509KeyPair}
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
	if err := r.reload(); err != nil {
		r.note(slog.LevelWarn, "keeping the last loaded TLS certificate", "error", err)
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
	sums := digests{sha256.Sum256(certPEM), sha256.Sum256(keyPEM)}
	switch {
	case r.cert != nil && sums == r.sums:
		r.pending, r.noted = nil, ""
		return nil
	case r.pending != nil && sums == r.pendingSums:
		r.promoteWhenValid()
		return nil
	case r.failed != nil && sums == r.failedSums:
		return r.failed
	}

	cert, err := r.parse(certPEM, keyPEM)
	if err != nil {
		r.failed = fmt.Errorf("parse key pair %s and %s: %w", r.certFile, r.keyFile, err)
		r.failedSums = sums
		return r.failed
	}
	if r.cert == nil {
		r.cert, r.sums = &cert, sums
		return nil
	}
	notBefore, err := certificateNotBefore(&cert)
	if err != nil {
		r.failed = fmt.Errorf("parse certificate %s: %w", r.certFile, err)
		r.failedSums = sums
		return r.failed
	}
	r.pending, r.pendingFrom, r.pendingSums = &cert, notBefore, sums
	r.promoteWhenValid()
	return nil
}

// promoteWhenValid serves the pending pair once its certificate is valid.
func (r *Reloader) promoteWhenValid() {
	if r.now().Before(r.pendingFrom) {
		r.note(slog.LevelInfo, "keeping the last loaded TLS certificate until the renewed one is valid",
			"notBefore", r.pendingFrom.UTC().Format(time.RFC3339))
		return
	}
	r.cert, r.sums, r.pending, r.noted = r.pending, r.pendingSums, nil, ""
	r.log.Info("loaded a renewed TLS certificate", "certFile", r.certFile, "keyFile", r.keyFile)
}

// note logs why the files are not served, once for each reason in a row.
func (r *Reloader) note(level slog.Level, msg string, args ...any) {
	reason := fmt.Sprint(append([]any{msg}, args...)...)
	if reason == r.noted {
		return
	}
	r.noted = reason
	r.log.Log(context.Background(), level, msg, append([]any{"certFile", r.certFile, "keyFile", r.keyFile}, args...)...)
}

func certificateNotBefore(cert *tls.Certificate) (time.Time, error) {
	leaf := cert.Leaf
	if leaf == nil {
		var err error
		if leaf, err = x509.ParseCertificate(cert.Certificate[0]); err != nil {
			return time.Time{}, err
		}
	}
	return leaf.NotBefore, nil
}
