// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package tlskeypair serves a TLS certificate and key read from files that can
// be replaced while the process runs.
package tlskeypair

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net"
	"os"
	"slices"
	"sync"
	"time"
)

// Peer says how peers verify the certificate.
type Peer struct {
	// Usage is the extended key usage peers verify the certificate for, such
	// as x509.ExtKeyUsageServerAuth.
	Usage x509.ExtKeyUsage
	// RootsFile names the CA certificates peers trust, when known. The
	// certificate is then verified exactly as they verify it. Otherwise the
	// certificates in the chain that issued it stand in for them.
	RootsFile string
	// ServerName is the name clients verify a server certificate for, when
	// known.
	ServerName string
	// IPAddresses are the addresses clients connect to when ServerName is
	// empty, such as the IP addresses of a Pod that Prometheus scrapes. A
	// client verifies a server certificate for the address it connects to,
	// so it must be valid for each of them. With neither, a server
	// certificate must name at least one host.
	IPAddresses []net.IP
}

// Reloader rereads its certificate and key files, and the CA certificates of
// its Peer, on every Certificate call. It switches to a new pair only once
// both files hold it and a peer can verify it (see chainUsability), so a
// writer that replaces one file before the other, installs a certificate or
// its issuer ahead of its start time, installs one that has expired, or
// installs one that peers reject for another reason, such as its key usage or
// names, never breaks a handshake.
type Reloader struct {
	certFile string
	keyFile  string
	peer     Peer
	log      *slog.Logger
	// now, parse and handshake are replaced in tests.
	now       func() time.Time
	parse     func(certPEM, keyPEM []byte) (tls.Certificate, error)
	handshake func(cert *tls.Certificate, usage x509.ExtKeyUsage) error

	mu sync.Mutex
	// cert is the pair served, parsed from file contents with digests sums, and
	// certUse says when a peer can verify it.
	cert    *tls.Certificate
	certUse chainUse
	sums    digests
	// pending is a pair the files hold that a peer cannot verify now: not yet,
	// or never. It replaces cert once a peer can, if the files still hold it
	// then, so one that never verifies never does.
	pending     *tls.Certificate
	pendingUse  chainUse
	pendingSums digests
	// failed is the error for file contents with digests failedSums, so contents
	// that do not parse are parsed again only once a file changes. A
	// handshake that timed out can pass on a later try, for example after
	// the process gets CPU again, so those contents are tried again at
	// retryAt, and retryDelay is how long the last failure waits. retryAt is
	// zero for a failure that a later try cannot change.
	failed     error
	failedSums digests
	retryAt    time.Time
	retryDelay time.Duration
	// roots are the last CA certificates read from the peer's RootsFile.
	// rootsErr says why the file cannot be used now, if it cannot: it could
	// not be read, or its contents, with digest rootsSum, hold no
	// certificate. rootsRead says the contents with digest rootsSum were
	// parsed, so they are not parsed again.
	roots     *roots
	rootsSum  [sha256.Size]byte
	rootsRead bool
	rootsErr  error
	// noted is the last reason logged for not serving the files, so each reason
	// is logged once, not on every handshake that meets it.
	noted string
	// invalid is the last reason Valid logged, so it too is logged once.
	invalid string
}

// digests identifies the contents of the certificate and key files.
type digests [2][sha256.Size]byte

// roots are CA certificates that peers trust.
type roots struct {
	certs []*x509.Certificate
	pool  *x509.CertPool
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

type usability int

const (
	usable usability = iota
	notYetValid
	expired
	unusable
)

var (
	errNeverValid = errors.New("the certificate is never valid while an issuer of it is")
	errNoHost     = errors.New("the certificate names no DNS name or IP address, so a client cannot match it to the host it connects to")
)

// New loads the pair once and fails when the files do not hold a usable pair,
// or the peer's RootsFile holds no CA certificate. The first pair is served
// even when a peer cannot verify it: there is no earlier one to keep. Valid
// reports that until a peer can.
func New(certFile, keyFile string, peer Peer) (*Reloader, error) {
	r := &Reloader{certFile: certFile, keyFile: keyFile, peer: peer, log: slog.Default(), now: time.Now, parse: tls.X509KeyPair, handshake: handshake}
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
// server whose chain is not valid should not count as ready. Neither should
// one whose peers' CA certificates cannot be used: peers that read the same
// file cannot verify anything.
func (r *Reloader) Valid() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.refresh()
	var err error
	switch state, at, why := r.certUse.at(r.now()); {
	case r.rootsErr != nil:
		err = fmt.Errorf("peers cannot verify the served TLS certificate chain: %w", r.rootsErr)
	case state == notYetValid:
		err = fmt.Errorf("the served TLS certificate chain is not valid until %s", at.UTC().Format(time.RFC3339))
	case state == expired:
		err = fmt.Errorf("the served TLS certificate chain expired at %s", at.UTC().Format(time.RFC3339))
	case state == unusable:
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
		args := []any{"error", err}
		if errors.Is(err, errHandshakeTimedOut) {
			args = append(args, "retryIn", r.retryDelay)
		}
		r.note(slog.LevelWarn, "keeping the last loaded TLS certificate", args...)
	}
}

func (r *Reloader) reload() error {
	if err := r.reloadRoots(); err != nil {
		return err
	}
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
	case r.failed != nil && sums == r.failedSums && (r.retryAt.IsZero() || r.now().Before(r.retryAt)):
		return r.failed
	}

	cert, err := r.parse(certPEM, keyPEM)
	if err != nil {
		return r.fail(sums, fmt.Errorf("parse key pair %s and %s: %w", r.certFile, r.keyFile, err))
	}
	use, err := chainUsability(&cert, r.peer, r.roots, r.now())
	if err != nil {
		return r.fail(sums, fmt.Errorf("parse certificate chain %s: %w", r.certFile, err))
	}
	if err := r.handshake(&cert, r.peer.Usage); err != nil {
		err = fmt.Errorf("key pair %s and %s cannot complete a TLS handshake: %w", r.certFile, r.keyFile, err)
		if errors.Is(err, errHandshakeTimedOut) {
			return r.failForNow(sums, err)
		}
		return r.fail(sums, err)
	}
	if sums == r.failedSums {
		r.failed, r.retryAt, r.retryDelay = nil, time.Time{}, 0
	}
	if r.cert == nil {
		r.cert, r.certUse, r.sums = &cert, use, sums
		return nil
	}
	r.pending, r.pendingUse, r.pendingSums = &cert, use, sums
	return r.promoteWhenValid()
}

// fail records err for contents with digests sums until a file changes.
func (r *Reloader) fail(sums digests, err error) error {
	r.failed, r.failedSums, r.retryAt, r.retryDelay = err, sums, time.Time{}, 0
	return err
}

// failForNow records err for contents with digests sums, and tries them again
// after a delay that doubles on each failure in a row, up to handshakeRetryMax.
func (r *Reloader) failForNow(sums digests, err error) error {
	delay := handshakeRetryFirst
	if sums == r.failedSums && !r.retryAt.IsZero() {
		delay = min(2*r.retryDelay, handshakeRetryMax)
	}
	r.failed, r.failedSums, r.retryAt, r.retryDelay = err, sums, r.now().Add(delay), delay
	return err
}

// reloadRoots rereads the peer's CA certificates, when it has a RootsFile. A
// peer that trusts other CAs verifies differently, so new ones judge the
// served and pending pairs again. While the file cannot be used, the pairs
// keep the last CA certificates that could.
func (r *Reloader) reloadRoots() error {
	if r.peer.RootsFile == "" {
		return nil
	}
	contents, err := os.ReadFile(r.peer.RootsFile)
	if err != nil {
		r.rootsErr, r.rootsRead = fmt.Errorf("read CA certificates: %w", err), false
		return r.rootsErr
	}
	sum := sha256.Sum256(contents)
	if r.rootsRead && sum == r.rootsSum {
		return r.rootsErr
	}
	r.rootsSum, r.rootsRead = sum, true
	certs := parseCertificates(contents)
	if len(certs) == 0 {
		r.rootsErr = fmt.Errorf("CA certificates %s hold no PEM certificate", r.peer.RootsFile)
		return r.rootsErr
	}
	r.rootsErr = nil
	r.roots = &roots{certs: certs, pool: x509.NewCertPool()}
	for _, c := range certs {
		r.roots.pool.AddCert(c)
	}
	// Both pairs parsed before, so judging them again cannot fail to parse.
	if r.cert != nil {
		r.certUse, _ = chainUsability(r.cert, r.peer, r.roots, r.now())
	}
	if r.pending != nil {
		r.pendingUse, _ = chainUsability(r.pending, r.peer, r.roots, r.now())
	}
	return nil
}

// parseCertificates returns the certificates in contents, skipping blocks that
// do not hold one, as x509.CertPool.AppendCertsFromPEM does for a peer that
// reads the same file.
func parseCertificates(contents []byte) []*x509.Certificate {
	var certs []*x509.Certificate
	for {
		var block *pem.Block
		block, contents = pem.Decode(contents)
		if block == nil {
			return certs
		}
		if block.Type != "CERTIFICATE" || len(block.Headers) != 0 {
			continue
		}
		if c, err := x509.ParseCertificate(block.Bytes); err == nil {
			certs = append(certs, c)
		}
	}
}

// handshakeTimeout bounds the in-memory handshake that tries a pair. A var so
// tests can shorten it.
var handshakeTimeout = 5 * time.Second

// After a handshake times out, the pair is tried again after handshakeRetryFirst,
// then after twice as long each time it times out again, up to
// handshakeRetryMax. Each try can hold handshakes for handshakeTimeout, so the
// first wait is no shorter than that.
const (
	handshakeRetryFirst = 5 * time.Second
	handshakeRetryMax   = 5 * time.Minute
)

// errHandshakeTimedOut marks a handshake that did not finish in time. A pair
// that fails the handshake fails every try, but one that timed out can pass on
// a later try.
var errHandshakeTimedOut = errors.New("the in-memory handshake did not finish in time")

// handshake completes a TLS handshake in memory with cert on the side that
// usage says it is used on, as a server for server authentication and as a
// client otherwise. crypto/tls cannot sign with every key that parses, such as
// a P-224 key, and a peer cannot use a pair the handshake fails with. The
// other side skips verification, which chainUsability judges.
func handshake(cert *tls.Certificate, usage x509.ExtKeyUsage) error {
	serverConfig := &tls.Config{MinVersion: tls.VersionTLS12}
	clientConfig := &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: true} //nolint:gosec // the chain is judged separately
	own := func(c, s error) error { return c }
	if usage == x509.ExtKeyUsageServerAuth {
		serverConfig.Certificates = []tls.Certificate{*cert}
		own = func(c, s error) error { return s }
	} else {
		other, err := throwawayCertificate()
		if err != nil {
			return err
		}
		serverConfig.Certificates = []tls.Certificate{other}
		serverConfig.ClientAuth = tls.RequireAnyClientCert
		// As a client that serves the pair through GetClientCertificate
		// does, send it even when it cannot be used.
		clientConfig.GetClientCertificate = func(*tls.CertificateRequestInfo) (*tls.Certificate, error) { return cert, nil }
	}
	serverEnd, clientEnd := net.Pipe()
	deadline := time.Now().Add(handshakeTimeout)
	_ = serverEnd.SetDeadline(deadline)
	_ = clientEnd.SetDeadline(deadline)
	serverErr := make(chan error, 1)
	go func() {
		serverErr <- tls.Server(serverEnd, serverConfig).Handshake()
		_ = serverEnd.Close()
	}()
	clientErr := tls.Client(clientEnd, clientConfig).Handshake()
	_ = clientEnd.Close()
	sErr := <-serverErr
	// The side that times out closes its end, so the other side can see only
	// a closed pipe.
	if errors.Is(clientErr, os.ErrDeadlineExceeded) || errors.Is(sErr, os.ErrDeadlineExceeded) {
		return fmt.Errorf("%w after %s", errHandshakeTimedOut, handshakeTimeout)
	}
	if err := own(clientErr, sErr); err != nil {
		return err
	}
	return errors.Join(clientErr, sErr)
}

var (
	throwawayOnce sync.Once
	throwaway     tls.Certificate
	throwawayErr  error
)

// throwawayCertificate returns a self-signed server certificate that the
// handshake for a client certificate runs against.
func throwawayCertificate() (tls.Certificate, error) {
	throwawayOnce.Do(func() {
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			throwawayErr = err
			return
		}
		template := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now(), NotAfter: time.Now().Add(100 * 365 * 24 * time.Hour)}
		der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
		if err != nil {
			throwawayErr = err
			return
		}
		throwaway = tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
	})
	return throwaway, throwawayErr
}

// promoteWhenValid serves the pending pair once a peer can verify it. Until
// then it waits; one that never verifies is never served.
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

// chainUsability says when a peer can verify the leaf of cert, by x509
// verification as the peer does: dates, the usage, name constraints, names
// and the rest.
//
// With the peer's CA certificates, cert is verified exactly as the peer
// verifies it, with the other certificates in cert as intermediates. Without
// them, which CA the peer trusts cannot be seen. Its chain ends at a CA that
// is one of the certificates in cert that issued the leaf, or above them, so
// the leaf is verified with each such issuer as the trust anchor, and the
// certificates above them are not judged. With no issuer in cert, the peer's
// CA issued the leaf, and only the leaf is judged.
//
// A server certificate is verified for the peer's ServerName, or else for each
// of its IPAddresses, and without either it must at least name a host. Every
// certificate in cert must parse, because a TLS peer rejects a chain with one
// that does not. now is when to judge why a chain that is never usable is not.
func chainUsability(cert *tls.Certificate, peer Peer, trusted *roots, now time.Time) (chainUse, error) {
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
	if peer.Usage == x509.ExtKeyUsageServerAuth && peer.ServerName == "" && len(leaf.DNSNames) == 0 && len(leaf.IPAddresses) == 0 {
		return chainUse{err: errNoHost}, nil
	}
	var verify func(t time.Time) (bool, error)
	dated := []*x509.Certificate{leaf}
	if trusted != nil {
		verify = verifyExactly(leaf, certs[1:], trusted.pool, peer)
		dated = append(append(dated, certs[1:]...), trusted.certs...)
	} else {
		issuers := issuersOf(leaf, certs[1:])
		verify = verifyThroughIssuers(leaf, issuers, peer)
		dated = append(dated, issuers...)
	}
	// The verdict can change only where a certificate it depends on starts
	// or ends, so judging the start of each range between those times judges
	// all of it. After the last one the leaf has expired.
	edges := make([]time.Time, 0, 2*len(dated))
	for _, c := range dated {
		edges = append(edges, c.NotBefore, c.NotAfter.Add(time.Nanosecond))
	}
	slices.SortFunc(edges, time.Time.Compare)
	edges = slices.CompactFunc(edges, time.Time.Equal)
	var use chainUse
	for i, from := range edges[:len(edges)-1] {
		ok, err := verify(from)
		if err != nil && use.err == nil {
			use.err = err
		}
		if ok {
			use.windows = append(use.windows, window{from: from, until: edges[i+1].Add(-time.Nanosecond)})
		}
	}
	if len(use.windows) > 0 {
		return use, nil
	}
	if trusted != nil {
		// Errors at other times can name those times; the error now is the
		// one the peer meets.
		_, use.err = verify(now)
	}
	if use.err == nil {
		use.err = errNeverValid
	}
	return use, nil
}

// verifyExactly verifies leaf as a peer that trusts pool does.
func verifyExactly(leaf *x509.Certificate, intermediates []*x509.Certificate, pool *x509.CertPool, peer Peer) func(time.Time) (bool, error) {
	inter := x509.NewCertPool()
	for _, c := range intermediates {
		inter.AddCert(c)
	}
	return func(t time.Time) (bool, error) {
		opts := x509.VerifyOptions{Roots: pool, Intermediates: inter, CurrentTime: t, KeyUsages: []x509.ExtKeyUsage{peer.Usage}}
		return verifyForHosts(leaf, opts, peer)
	}
}

// verifyForHosts verifies leaf with opts for each host a peer verifies it for:
// the peer's ServerName, else each of its IPAddresses, else none.
func verifyForHosts(leaf *x509.Certificate, opts x509.VerifyOptions, peer Peer) (bool, error) {
	hosts := []string{peer.ServerName}
	if peer.ServerName == "" && len(peer.IPAddresses) > 0 {
		hosts = nil
		for _, ip := range peer.IPAddresses {
			hosts = append(hosts, ip.String())
		}
	}
	for _, host := range hosts {
		opts.DNSName = host
		if _, err := leaf.Verify(opts); err != nil {
			return false, fmt.Errorf("verify for %s: %w", usageName(peer.Usage), err)
		}
	}
	return true, nil
}

// issuersOf returns the certificates in others that issued leaf.
func issuersOf(leaf *x509.Certificate, others []*x509.Certificate) []*x509.Certificate {
	var issuers []*x509.Certificate
	for _, c := range others {
		// Only the name and the key: verification judges the rest, such as
		// whether c may sign.
		if bytes.Equal(leaf.RawIssuer, c.RawSubject) && c.CheckSignature(leaf.SignatureAlgorithm, leaf.RawTBSCertificate, leaf.Signature) == nil {
			issuers = append(issuers, c)
		}
	}
	return issuers
}

// verifyThroughIssuers verifies leaf at t with each of issuers that is valid
// then as the trust anchor, or with none when there is no issuer. An error is
// returned only when the reason is not the time.
func verifyThroughIssuers(leaf *x509.Certificate, issuers []*x509.Certificate, peer Peer) func(time.Time) (bool, error) {
	return func(t time.Time) (bool, error) {
		if t.Before(leaf.NotBefore) || t.After(leaf.NotAfter) {
			return false, nil
		}
		anchors := x509.NewCertPool()
		valid := 0
		for _, c := range issuers {
			if !t.Before(c.NotBefore) && !t.After(c.NotAfter) {
				anchors.AddCert(c)
				valid++
			}
		}
		switch {
		case valid == 0 && len(issuers) > 0:
			// Every issuer has expired or starts later.
			return false, nil
		case valid == 0:
			// A leaf among the roots ends its own chain, so only its dates,
			// usage and names are judged.
			anchors.AddCert(leaf)
		}
		opts := x509.VerifyOptions{Roots: anchors, CurrentTime: t, KeyUsages: []x509.ExtKeyUsage{peer.Usage}}
		return verifyForHosts(leaf, opts, peer)
	}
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
