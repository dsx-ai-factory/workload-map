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
	"errors"
	"fmt"
	"log/slog"
	"os"
	"slices"
	"sync"
	"time"
)

// Reloader rereads its certificate and key files on every Certificate call.
// It switches to a new pair only once both files hold it and a peer can verify
// it (see chainUsability), so a writer that replaces one file before the
// other, installs a certificate or its issuer ahead of its start time,
// installs one that has expired, or installs one that its issuer's
// restrictions rule out, such as for another key usage or name, never breaks
// a handshake.
type Reloader struct {
	certFile string
	keyFile  string
	// usage is the extended key usage peers verify the chain for: server
	// authentication for a serving certificate, client authentication for a
	// client one.
	usage x509.ExtKeyUsage
	log   *slog.Logger
	// now and parse are replaced in tests.
	now   func() time.Time
	parse func(certPEM, keyPEM []byte) (tls.Certificate, error)

	mu sync.Mutex
	// cert is the pair served, parsed from file contents with digests sums, and
	// certUse says when a peer can verify its chain.
	cert    *tls.Certificate
	certUse chainUse
	sums    digests
	// pending is a pair the files hold that a peer cannot verify now: not yet,
	// or never. It replaces cert once a peer can, if the files still hold it
	// then, so one that has expired or is for another usage never does.
	pending     *tls.Certificate
	pendingUse  chainUse
	pendingSums digests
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
// Peers verify its chain for usage, such as x509.ExtKeyUsageServerAuth. The
// first pair is served even when a peer cannot verify it: there is no earlier
// one to keep. Valid reports that until a peer can.
func New(certFile, keyFile string, usage x509.ExtKeyUsage) (*Reloader, error) {
	r := &Reloader{certFile: certFile, keyFile: keyFile, usage: usage, log: slog.Default(), now: time.Now, parse: tls.X509KeyPair}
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

// Valid rereads the files like Certificate, then reports whether a peer can
// verify the chain it would serve now. A peer rejects it otherwise, so a
// server whose chain is not valid should not count as ready.
func (r *Reloader) Valid() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.refresh()
	var err error
	switch state, at, why := r.certUse.at(r.now()); state {
	case notYetValid:
		err = fmt.Errorf("the served TLS certificate chain is not valid until %s", at.UTC().Format(time.RFC3339))
	case expired:
		err = fmt.Errorf("the served TLS certificate chain expired at %s", at.UTC().Format(time.RFC3339))
	case unusable:
		err = fmt.Errorf("the served TLS certificate chain cannot be used: %w", why)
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
	use, err := chainUsability(&cert, r.usage)
	if err != nil {
		r.failed = fmt.Errorf("parse certificate chain %s: %w", r.certFile, err)
		r.failedSums = sums
		return r.failed
	}
	if r.cert == nil {
		r.cert, r.certUse, r.sums = &cert, use, sums
		return nil
	}
	r.pending, r.pendingUse, r.pendingSums = &cert, use, sums
	return r.promoteWhenValid()
}

// promoteWhenValid serves the pending pair once a peer can verify its chain.
// Until then it waits; a chain that has expired, or that is for another usage,
// is never served.
func (r *Reloader) promoteWhenValid() error {
	switch state, at, why := r.pendingUse.at(r.now()); state {
	case notYetValid:
		r.note(slog.LevelInfo, "keeping the last loaded TLS certificate until the renewed one is valid",
			"notBefore", at.UTC().Format(time.RFC3339))
		return nil
	case expired:
		return fmt.Errorf("renewed certificate chain %s expired at %s", r.certFile, at.UTC().Format(time.RFC3339))
	case unusable:
		return fmt.Errorf("renewed certificate chain %s cannot be used: %w", r.certFile, why)
	}
	r.cert, r.certUse, r.sums = r.pending, r.pendingUse, r.pendingSums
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

// chainUse says when a peer can verify a chain: within any one of windows.
// When there is none, err says why.
type chainUse struct {
	windows []window
	err     error
}

// window is a range, both ends inclusive as x509 verification checks them, in
// which a peer can verify the chain.
type window struct {
	from, until time.Time
}

var errNeverValid = errors.New("the certificate is never valid while an issuer of it is")

type usability int

const (
	usable usability = iota
	notYetValid
	expired
	unusable
)

// at reports whether a peer can verify the chain at t. If not, it returns the
// earliest time a later window starts, or else the latest time one ended, or
// else why the chain is never usable.
func (u chainUse) at(t time.Time) (usability, time.Time, error) {
	var next, last time.Time
	for _, w := range u.windows {
		switch {
		case t.Before(w.from):
			if next.IsZero() || w.from.Before(next) {
				next = w.from
			}
		case t.After(w.until):
			if w.until.After(last) {
				last = w.until
			}
		default:
			return usable, time.Time{}, nil
		}
	}
	switch {
	case !next.IsZero():
		return notYetValid, next, nil
	case !last.IsZero():
		return expired, last, nil
	}
	return unusable, time.Time{}, u.err
}

// chainUsability says when a peer can verify the leaf of cert, judging it
// with the other certificates in cert that issued it, by x509 verification as
// the peer does: their dates, the usage, name constraints and the rest.
//
// A peer's chain ends at a CA it trusts: one of those issuers, or one above
// them. Which one cannot be seen here, so certificates above the issuers are
// not judged, and an issuer that has expired is skipped, as verification
// skips it. A peer that still verifies the leaf trusts that key through
// another certificate, such as a root that cert holds an expired
// cross-signed copy of. With no issuer left, only the leaf is judged. An
// issuer that is not valid yet is waited for, since the wait ends on its own.
// Every certificate must parse, because a TLS peer rejects a chain with one
// that does not.
func chainUsability(cert *tls.Certificate, usage x509.ExtKeyUsage) (chainUse, error) {
	certs := make([]*x509.Certificate, len(cert.Certificate))
	for i, der := range cert.Certificate {
		if i == 0 && cert.Leaf != nil {
			certs[i] = cert.Leaf
			continue
		}
		var err error
		if certs[i], err = x509.ParseCertificate(der); err != nil {
			return chainUse{}, err
		}
	}
	leaf := certs[0]
	var issuers []*x509.Certificate
	for _, c := range certs[1:] {
		// Only the name and the key: verification judges the rest, such as
		// whether c may sign.
		if bytes.Equal(leaf.RawIssuer, c.RawSubject) && c.CheckSignature(leaf.SignatureAlgorithm, leaf.RawTBSCertificate, leaf.Signature) == nil {
			issuers = append(issuers, c)
		}
	}
	// The verdict can change only where the leaf or an issuer starts or ends,
	// so judging the start of each range between those times judges all of
	// it. After the last one the leaf has expired.
	edges := []time.Time{leaf.NotBefore, leaf.NotAfter.Add(time.Nanosecond)}
	for _, c := range issuers {
		edges = append(edges, c.NotBefore, c.NotAfter.Add(time.Nanosecond))
	}
	slices.SortFunc(edges, time.Time.Compare)
	edges = slices.CompactFunc(edges, time.Time.Equal)
	var use chainUse
	for i, from := range edges[:len(edges)-1] {
		ok, err := verifiesAt(leaf, issuers, usage, from)
		if err != nil && use.err == nil {
			use.err = err
		}
		if !ok {
			continue
		}
		use.windows = append(use.windows, window{from: from, until: edges[i+1].Add(-time.Nanosecond)})
	}
	if len(use.windows) == 0 && use.err == nil {
		use.err = errNeverValid
	}
	return use, nil
}

// verifiesAt reports whether a peer can verify leaf at t through one of
// issuers that is valid then, or through none once every one has expired. err
// says why not, unless the reason is the time.
func verifiesAt(leaf *x509.Certificate, issuers []*x509.Certificate, usage x509.ExtKeyUsage, t time.Time) (bool, error) {
	if t.Before(leaf.NotBefore) || t.After(leaf.NotAfter) {
		return false, nil
	}
	roots := x509.NewCertPool()
	valid, waiting := 0, false
	for _, c := range issuers {
		switch {
		case t.After(c.NotAfter):
		case t.Before(c.NotBefore):
			waiting = true
		default:
			roots.AddCert(c)
			valid++
		}
	}
	if valid == 0 {
		if waiting {
			return false, nil
		}
		// A leaf among the roots ends its own chain, so only its dates
		// and usage are judged.
		roots.AddCert(leaf)
	}
	if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, CurrentTime: t, KeyUsages: []x509.ExtKeyUsage{usage}}); err != nil {
		return false, fmt.Errorf("verify for %s: %w", usageName(usage), err)
	}
	return true, nil
}

func usageName(usage x509.ExtKeyUsage) string {
	switch usage {
	case x509.ExtKeyUsageServerAuth:
		return "server authentication"
	case x509.ExtKeyUsageClientAuth:
		return "client authentication"
	}
	return fmt.Sprintf("extended key usage %d", usage)
}
