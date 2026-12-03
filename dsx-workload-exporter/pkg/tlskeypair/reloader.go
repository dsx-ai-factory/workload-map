// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package tlskeypair serves a TLS certificate and key read from files that can
// be replaced while the process runs.
package tlskeypair

import (
	"bytes"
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
// chain is valid, so a writer that replaces one file before the other,
// installs a certificate or intermediate ahead of its start time, or installs
// one that has expired, never breaks a handshake.
type Reloader struct {
	certFile string
	keyFile  string
	log      *slog.Logger
	// now and parse are replaced in tests.
	now   func() time.Time
	parse func(certPEM, keyPEM []byte) (tls.Certificate, error)

	mu sync.Mutex
	// cert is the pair served, parsed from file contents with digests sums. Its
	// chain is valid from certFrom to certUntil.
	cert      *tls.Certificate
	certFrom  time.Time
	certUntil time.Time
	sums      digests
	// pending is a pair the files hold whose certificate is not valid: not yet,
	// or no longer. It replaces cert while it is valid, if the files still hold
	// it then, so an expired one never does.
	pending      *tls.Certificate
	pendingFrom  time.Time
	pendingUntil time.Time
	pendingSums  digests
	// failed is the error for file contents with digests failedSums, so contents
	// that do not parse are parsed again only once a file changes.
	failed     error
	failedSums digests
	// noted is the last reason logged for not serving the files, so each reason
	// is logged once, not on every handshake that meets it.
	noted string
	// invalid is the last reason Valid logged, so it too is logged once.
	invalid string
}

// digests identifies the contents of the certificate and key files.
type digests [2][sha256.Size]byte

// New loads the pair once and fails when the files do not hold a usable pair.
// The first pair is served even when its chain is not valid yet or has expired:
// there is no earlier one to keep. Valid reports that until it is valid.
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
	r.refresh()
	return r.cert
}

// Valid rereads the files like Certificate, then reports whether the chain it
// would serve now is valid. A client that verifies the chain rejects it
// otherwise, so a server that is not valid should not count as ready.
func (r *Reloader) Valid() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.refresh()
	var err error
	switch now := r.now(); {
	case now.Before(r.certFrom):
		err = fmt.Errorf("the served TLS certificate chain is not valid until %s", r.certFrom.UTC().Format(time.RFC3339))
	case now.After(r.certUntil):
		err = fmt.Errorf("the served TLS certificate chain expired at %s", r.certUntil.UTC().Format(time.RFC3339))
	}
	reason := ""
	if err != nil {
		reason = err.Error()
	}
	if reason != r.invalid {
		if err != nil {
			r.log.Warn("reporting not ready", "certFile", r.certFile, "keyFile", r.keyFile, "error", err)
		} else {
			r.log.Info("the served TLS certificate chain is valid", "certFile", r.certFile, "keyFile", r.keyFile)
		}
		r.invalid = reason
	}
	return err
}

func (r *Reloader) refresh() {
	if err := r.reload(); err != nil {
		r.note(slog.LevelWarn, "keeping the last loaded TLS certificate", "error", err)
	}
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
		return r.promoteWhenValid()
	case r.failed != nil && sums == r.failedSums:
		return r.failed
	}

	cert, err := r.parse(certPEM, keyPEM)
	if err != nil {
		r.failed = fmt.Errorf("parse key pair %s and %s: %w", r.certFile, r.keyFile, err)
		r.failedSums = sums
		return r.failed
	}
	from, until, err := chainValidity(&cert)
	if err != nil {
		r.failed = fmt.Errorf("parse certificate chain %s: %w", r.certFile, err)
		r.failedSums = sums
		return r.failed
	}
	if r.cert == nil {
		r.cert, r.certFrom, r.certUntil, r.sums = &cert, from, until, sums
		return nil
	}
	r.pending, r.pendingFrom, r.pendingUntil, r.pendingSums = &cert, from, until, sums
	return r.promoteWhenValid()
}

// promoteWhenValid serves the pending pair while its chain is valid, the same
// NotBefore to NotAfter range, both inclusive, that x509 verification accepts.
// Before that range it waits; after it, the pair is never served.
func (r *Reloader) promoteWhenValid() error {
	switch now := r.now(); {
	case now.After(r.pendingUntil):
		return fmt.Errorf("renewed certificate chain %s expired at %s", r.certFile, r.pendingUntil.UTC().Format(time.RFC3339))
	case now.Before(r.pendingFrom):
		r.note(slog.LevelInfo, "keeping the last loaded TLS certificate until the renewed one is valid",
			"notBefore", r.pendingFrom.UTC().Format(time.RFC3339))
		return nil
	}
	r.cert, r.certFrom, r.certUntil, r.sums = r.pending, r.pendingFrom, r.pendingUntil, r.pendingSums
	r.pending, r.noted = nil, ""
	r.log.Info("loaded a renewed TLS certificate", "certFile", r.certFile, "keyFile", r.keyFile)
	return nil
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

// chainValidity returns when every certificate on the leaf's issuing path in
// cert is valid: from the latest NotBefore to the earliest NotAfter. The path
// starts at the leaf and follows each certificate's issuer among the others,
// in any order, as a verifying client builds it. A certificate off that path
// does not limit the range. Every certificate must parse, because a TLS client
// rejects a chain with one that does not.
func chainValidity(cert *tls.Certificate) (from, until time.Time, err error) {
	certs := make([]*x509.Certificate, len(cert.Certificate))
	for i, der := range cert.Certificate {
		if i == 0 && cert.Leaf != nil {
			certs[i] = cert.Leaf
			continue
		}
		if certs[i], err = x509.ParseCertificate(der); err != nil {
			return time.Time{}, time.Time{}, err
		}
	}
	onPath := make([]bool, len(certs))
	from, until = certs[0].NotBefore, certs[0].NotAfter
	for i := 0; i >= 0; {
		onPath[i] = true
		issued := certs[i]
		i = -1
		for j, issuer := range certs {
			if !onPath[j] && bytes.Equal(issued.RawIssuer, issuer.RawSubject) && issued.CheckSignatureFrom(issuer) == nil {
				i = j
				if issuer.NotBefore.After(from) {
					from = issuer.NotBefore
				}
				if issuer.NotAfter.Before(until) {
					until = issuer.NotAfter
				}
				break
			}
		}
	}
	return from, until, nil
}
