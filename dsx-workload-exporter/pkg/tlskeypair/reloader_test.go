// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package tlskeypair

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// testIssuer is a CA that signs certificates in chain tests.
type testIssuer struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
}

func TestNewNamesTheFilesThatFailToLoad(t *testing.T) {
	dir, other := t.TempDir(), t.TempDir()
	writePair(t, dir, 1)
	writePair(t, other, 2)
	certFile, keyFile := filepath.Join(dir, "tls.crt"), filepath.Join(other, "tls.key")
	_, err := New(certFile, keyFile, Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.ErrorContains(t, err, certFile)
	require.ErrorContains(t, err, keyFile)

	missing := filepath.Join(t.TempDir(), "tls.key")
	_, err = New(certFile, missing, Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.ErrorIs(t, err, fs.ErrNotExist)
	require.ErrorContains(t, err, missing)
}

func TestCertificateKeepsLastPairUntilBothFilesChange(t *testing.T) {
	for first, second := range map[string]string{"tls.crt": "tls.key", "tls.key": "tls.crt"} {
		t.Run(first+" replaced first", func(t *testing.T) {
			dir := t.TempDir()
			writePair(t, dir, 1)
			pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
			require.NoError(t, err)
			var logs bytes.Buffer
			pair.log = slog.New(slog.NewTextHandler(&logs, nil))
			served := pair.Certificate()
			require.Same(t, served, pair.Certificate(), "unchanged files must not be parsed again")

			next := t.TempDir()
			writePair(t, next, 2)
			require.NoError(t, os.Rename(filepath.Join(next, first), filepath.Join(dir, first)))
			require.Same(t, served, pair.Certificate(), "a file without its counterpart must not replace the served pair")
			require.Same(t, served, pair.Certificate())
			require.Equal(t, 1, strings.Count(logs.String(), "keeping the last loaded TLS certificate"), "a pair that does not load is logged once")

			require.NoError(t, os.Rename(filepath.Join(next, second), filepath.Join(dir, second)))
			require.EqualValues(t, 2, serial(t, pair.Certificate()))
			require.Contains(t, logs.String(), "loaded a renewed TLS certificate")
		})
	}
}

func TestCertificateKeepsLastPairWhileAFileIsMissing(t *testing.T) {
	dir := t.TempDir()
	writePair(t, dir, 1)
	keyFile := filepath.Join(dir, "tls.key")
	pair, err := New(filepath.Join(dir, "tls.crt"), keyFile, Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	pair.log = slog.New(slog.DiscardHandler)
	served := pair.Certificate()

	require.NoError(t, os.Remove(keyFile))
	require.Same(t, served, pair.Certificate())

	writePair(t, dir, 2)
	require.EqualValues(t, 2, serial(t, pair.Certificate()))
}

func TestCertificateParsesContentsThatFailOnlyOnce(t *testing.T) {
	dir := t.TempDir()
	writePair(t, dir, 1)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	pair.log = slog.New(slog.DiscardHandler)
	parses := countParses(pair)
	served := pair.Certificate()

	next := t.TempDir()
	writePair(t, next, 2)
	require.NoError(t, os.Rename(filepath.Join(next, "tls.crt"), filepath.Join(dir, "tls.crt")))
	for range 10 {
		require.Same(t, served, pair.Certificate())
	}
	require.Equal(t, 1, *parses, "files that did not parse are parsed again only once one changes")

	require.NoError(t, os.Rename(filepath.Join(next, "tls.key"), filepath.Join(dir, "tls.key")))
	require.EqualValues(t, 2, serial(t, pair.Certificate()))
	require.Equal(t, 2, *parses)
}

func TestCertificateKeepsTheWorkingPairWhenTheRenewedKeyCannotCompleteAHandshake(t *testing.T) {
	for name, usage := range map[string]x509.ExtKeyUsage{
		"a server certificate": x509.ExtKeyUsageServerAuth,
		"a client certificate": x509.ExtKeyUsageClientAuth,
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writePair(t, dir, 1)
			pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: usage})
			require.NoError(t, err)
			var logs bytes.Buffer
			pair.log = slog.New(slog.NewTextHandler(&logs, nil))
			parses := countParses(pair)
			clock := time.Now()
			pair.now = func() time.Time { return clock }
			served := pair.Certificate()

			writePairWithKey(t, dir, 2, p224Key(t))
			for range 3 {
				require.Same(t, served, pair.Certificate(), "crypto/tls cannot sign with a P-224 key")
			}
			require.NoError(t, pair.Valid(), "the working pair is still served")
			clock = clock.Add(time.Hour)
			require.Same(t, served, pair.Certificate(), "a handshake that fails, rather than timing out, is not tried again")
			require.Equal(t, 1, *parses, "the pair is parsed once")
			require.Equal(t, 1, strings.Count(logs.String(), "cannot complete a TLS handshake"), "the reason is logged once")
			require.Contains(t, logs.String(), "P-224")
		})
	}
}

func TestCertificateTriesARenewalAgainAfterItsHandshakeTimesOut(t *testing.T) {
	dir := t.TempDir()
	writePair(t, dir, 1)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	var logs bytes.Buffer
	pair.log = slog.New(slog.NewTextHandler(&logs, nil))
	clock := time.Now()
	pair.now = func() time.Time { return clock }
	// The first two tries time out, as in a process starved of CPU.
	tries := 0
	pair.handshake = func(cert *tls.Certificate, usage x509.ExtKeyUsage) error {
		tries++
		if tries <= 2 {
			return fmt.Errorf("%w after %s", errHandshakeTimedOut, handshakeTimeout)
		}
		return handshake(cert, usage)
	}
	served := pair.Certificate()

	writePair(t, dir, 2)
	require.Same(t, served, pair.Certificate(), "the renewal timed out")
	require.Contains(t, logs.String(), "retryIn=5s")
	clock = clock.Add(handshakeRetryFirst - time.Nanosecond)
	for range 3 {
		require.Same(t, served, pair.Certificate())
	}
	require.Equal(t, 1, tries, "the renewal is not tried again before the delay")

	clock = clock.Add(time.Nanosecond)
	require.Same(t, served, pair.Certificate(), "the second try times out too")
	require.Equal(t, 2, tries)
	require.Contains(t, logs.String(), "retryIn=10s", "the delay doubles")
	clock = clock.Add(2*handshakeRetryFirst - time.Nanosecond)
	require.Same(t, served, pair.Certificate())
	require.Equal(t, 2, tries)

	clock = clock.Add(time.Nanosecond)
	require.EqualValues(t, 2, serial(t, pair.Certificate()), "the renewal is served after a try passes")
	require.Equal(t, 3, tries)
	require.NoError(t, pair.Valid())
}

func TestCertificateWaitsAtMostHandshakeRetryMaxBetweenTries(t *testing.T) {
	dir := t.TempDir()
	writePair(t, dir, 1)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	pair.log = slog.New(slog.DiscardHandler)
	clock := time.Now()
	pair.now = func() time.Time { return clock }
	pair.handshake = func(*tls.Certificate, x509.ExtKeyUsage) error {
		return fmt.Errorf("%w after %s", errHandshakeTimedOut, handshakeTimeout)
	}
	served := pair.Certificate()

	writePair(t, dir, 2)
	var delays []time.Duration
	for range 8 {
		require.Same(t, served, pair.Certificate())
		delays = append(delays, pair.retryAt.Sub(clock))
		clock = pair.retryAt
	}
	require.Equal(t, []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second, 40 * time.Second,
		80 * time.Second, 160 * time.Second, handshakeRetryMax, handshakeRetryMax}, delays)
}

func TestHandshakeReportsATimeoutThatCanPassLater(t *testing.T) {
	timeout := handshakeTimeout
	handshakeTimeout = 50 * time.Millisecond
	t.Cleanup(func() { handshakeTimeout = timeout })
	for name, usage := range map[string]x509.ExtKeyUsage{
		"a server certificate": x509.ExtKeyUsageServerAuth,
		"a client certificate": x509.ExtKeyUsageClientAuth,
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writePair(t, dir, 1)
			cert, err := tls.LoadX509KeyPair(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
			require.NoError(t, err)
			// Signing stalls past the deadline, as in a process starved of CPU.
			release := make(chan struct{})
			time.AfterFunc(300*time.Millisecond, func() { close(release) })
			cert.PrivateKey = stalledSigner{Signer: cert.PrivateKey.(crypto.Signer), release: release}
			require.ErrorIs(t, handshake(&cert, usage), errHandshakeTimedOut)
		})
	}

	dir := t.TempDir()
	writePairWithKey(t, dir, 1, p224Key(t))
	cert, err := tls.LoadX509KeyPair(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
	require.NoError(t, err)
	err = handshake(&cert, x509.ExtKeyUsageServerAuth)
	require.Error(t, err)
	require.NotErrorIs(t, err, errHandshakeTimedOut, "a key that cannot sign fails at once")
}

// stalledSigner signs only after release is closed.
type stalledSigner struct {
	crypto.Signer
	release <-chan struct{}
}

func (s stalledSigner) Sign(random io.Reader, digest []byte, opts crypto.SignerOpts) ([]byte, error) {
	<-s.release
	return s.Signer.Sign(random, digest, opts)
}

func TestNewRejectsAKeyThatCannotCompleteAHandshake(t *testing.T) {
	dir := t.TempDir()
	writePairWithKey(t, dir, 1, p224Key(t))
	_, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.ErrorContains(t, err, "cannot complete a TLS handshake")
}

func TestCertificateServesARenewedCertificateOnceItIsValid(t *testing.T) {
	dir := t.TempDir()
	writePair(t, dir, 1)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	var logs bytes.Buffer
	pair.log = slog.New(slog.NewTextHandler(&logs, nil))
	clock := time.Now()
	pair.now = func() time.Time { return clock }
	parses := countParses(pair)
	served := pair.Certificate()

	writePairFrom(t, dir, 2, clock.Add(20*time.Minute))
	for range 3 {
		require.Same(t, served, pair.Certificate(), "the renewed certificate is not valid yet")
	}
	require.Equal(t, 1, strings.Count(logs.String(), "until the renewed one is valid"), "the wait is logged once")

	clock = clock.Add(20 * time.Minute)
	require.EqualValues(t, 2, serial(t, pair.Certificate()), "served once valid, with no further file change")
	require.Equal(t, 1, *parses, "the held pair is not parsed again")
	require.Contains(t, logs.String(), "loaded a renewed TLS certificate")
}

func TestNewServesAFirstCertificateThatIsNotValidYet(t *testing.T) {
	dir := t.TempDir()
	writePairFrom(t, dir, 1, time.Now().Add(time.Hour))
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	require.EqualValues(t, 1, serial(t, pair.Certificate()), "with no earlier pair there is nothing else to serve")
}

func TestCertificateKeepsServingWhenTheRenewedCertificateHasExpired(t *testing.T) {
	dir := t.TempDir()
	writePair(t, dir, 1)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	var logs bytes.Buffer
	pair.log = slog.New(slog.NewTextHandler(&logs, nil))
	parses := countParses(pair)
	served := pair.Certificate()

	writePairValid(t, dir, 2, time.Now().Add(-3*time.Hour), time.Now().Add(-time.Hour))
	for range 3 {
		require.Same(t, served, pair.Certificate(), "an expired certificate never replaces a valid one")
	}
	require.Equal(t, 1, *parses, "the expired pair is parsed once")
	require.Equal(t, 1, strings.Count(logs.String(), "expired at"), "the expiry is logged once")

	writePair(t, dir, 3)
	require.EqualValues(t, 3, serial(t, pair.Certificate()), "a valid certificate written after it is served")
}

func TestCertificateNeverServesARenewedCertificateThatExpiresWhileItWaits(t *testing.T) {
	dir := t.TempDir()
	clock := time.Now()
	writePairValid(t, dir, 1, clock.Add(-time.Minute), clock.Add(24*time.Hour))
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	pair.now = func() time.Time { return clock }
	parses := countParses(pair)
	served := pair.Certificate()

	writePairValid(t, dir, 2, clock.Add(20*time.Minute), clock.Add(time.Hour))
	require.Same(t, served, pair.Certificate(), "the renewed certificate is not valid yet")

	clock = clock.Add(2 * time.Hour)
	require.Same(t, served, pair.Certificate(), "the first handshake after the wait comes after its NotAfter")
	require.Equal(t, 1, *parses, "the held pair is not parsed again")
}

func TestCertificateServesARenewedCertificateAtItsNotAfter(t *testing.T) {
	dir := t.TempDir()
	writePair(t, dir, 1)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	// x509 stores whole seconds, so the clock can equal NotAfter exactly.
	notAfter := time.Now().Add(time.Hour).Truncate(time.Second)
	pair.now = func() time.Time { return notAfter }

	writePairValid(t, dir, 2, notAfter.Add(-2*time.Hour), notAfter)
	require.EqualValues(t, 2, serial(t, pair.Certificate()), "x509 verification accepts a certificate at its NotAfter")
}

func TestNewServesAFirstCertificateThatHasExpired(t *testing.T) {
	dir := t.TempDir()
	writePairValid(t, dir, 1, time.Now().Add(-3*time.Hour), time.Now().Add(-time.Hour))
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	require.EqualValues(t, 1, serial(t, pair.Certificate()), "with no earlier pair there is nothing else to serve")
}

func TestCertificateHoldsARenewedChainUntilItsIntermediateIsValid(t *testing.T) {
	dir := t.TempDir()
	writePair(t, dir, 1)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	clock := time.Now()
	pair.now = func() time.Time { return clock }
	parses := countParses(pair)
	served := pair.Certificate()

	root := newIssuer(t, "root", clock.Add(-time.Hour), clock.Add(24*time.Hour), nil)
	intermediate := newIssuer(t, "intermediate", clock.Add(20*time.Minute), clock.Add(24*time.Hour), &root)
	writeChain(t, dir, 2, clock.Add(-time.Minute), clock.Add(12*time.Hour), intermediate, intermediate.cert)
	for range 3 {
		require.Same(t, served, pair.Certificate(), "the intermediate that signs the renewed certificate is not valid yet")
	}

	clock = clock.Add(20 * time.Minute)
	require.EqualValues(t, 2, serial(t, pair.Certificate()), "served once the whole chain is valid")
	require.Equal(t, 1, *parses, "the held pair is not parsed again")
}

func TestCertificateDoesNotJudgeCertificatesAboveTheIssuerWithoutTheCA(t *testing.T) {
	now := time.Now()
	oldRoot := newIssuer(t, "old root", now.Add(-30*24*time.Hour), now.Add(-2*time.Hour), nil)
	root := newIssuer(t, "root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil)
	expiredCopy := crossSign(t, root, now.Add(-20*24*time.Hour), now.Add(-3*time.Hour), &oldRoot)
	futureCopy := crossSign(t, root, now.Add(20*time.Minute), now.Add(48*time.Hour), &oldRoot)
	intermediate := newIssuer(t, "intermediate", now.Add(-time.Hour), now.Add(24*time.Hour), &root)
	for name, tc := range map[string]struct {
		issuer testIssuer
		bundle []*x509.Certificate
	}{
		"the root beside its expired copy": {
			issuer: root, bundle: []*x509.Certificate{expiredCopy.cert, root.cert},
		},
		"an expired copy of the root above the intermediate": {
			issuer: intermediate, bundle: []*x509.Certificate{intermediate.cert, expiredCopy.cert},
		},
		"a copy of the root above the intermediate that is not valid yet": {
			issuer: intermediate, bundle: []*x509.Certificate{intermediate.cert, futureCopy.cert},
		},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writePair(t, dir, 1)
			pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
			require.NoError(t, err)
			pair.now = func() time.Time { return now }
			writeChain(t, dir, 2, now.Add(-time.Minute), now.Add(12*time.Hour), tc.issuer, tc.bundle...)
			require.EqualValues(t, 2, serial(t, pair.Certificate()), "the renewal is served")

			first, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
			require.NoError(t, err)
			first.now = func() time.Time { return now }
			require.NoError(t, first.Valid(), "a new Pod with this chain is ready")
		})
	}
}

func TestCertificateUsesTheCAToJudgeACopyOfTheRootThatIssuedIt(t *testing.T) {
	now := time.Now()
	oldRoot := newIssuer(t, "old root", now.Add(-30*24*time.Hour), now.Add(48*time.Hour), nil)
	root := newIssuer(t, "root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil)
	for name, tc := range map[string]struct {
		copyOfRoot testIssuer
		withoutCA  string
	}{
		"a copy that has expired": {
			copyOfRoot: crossSign(t, root, now.Add(-20*24*time.Hour), now.Add(-3*time.Hour), &oldRoot),
			withoutCA:  "never valid",
		},
		"a copy that is not valid yet": {
			copyOfRoot: crossSign(t, root, now.Add(20*time.Minute), now.Add(48*time.Hour), &oldRoot),
			withoutCA:  "not valid until",
		},
	} {
		t.Run(name, func(t *testing.T) {
			// The copy is the only certificate in tls.crt that issued the
			// leaf. Without the CA it stands in for the root; with it, the
			// root ends the chain and the copy is not needed.
			dir := t.TempDir()
			writeChain(t, dir, 1, now.Add(-time.Minute), now.Add(12*time.Hour), root, tc.copyOfRoot.cert)
			withoutCA, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
			require.NoError(t, err)
			withoutCA.now = func() time.Time { return now }
			require.ErrorContains(t, withoutCA.Valid(), tc.withoutCA)

			caFile := writeRoots(t, t.TempDir(), root.cert)
			withCA, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth, RootsFile: caFile})
			require.NoError(t, err)
			withCA.now = func() time.Time { return now }
			require.NoError(t, withCA.Valid(), "a new Pod with this chain is ready")

			renewing := t.TempDir()
			writePair(t, renewing, 1)
			pair, err := New(filepath.Join(renewing, "tls.crt"), filepath.Join(renewing, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth, RootsFile: caFile})
			require.NoError(t, err)
			pair.now = func() time.Time { return now }
			writeChain(t, renewing, 2, now.Add(-time.Minute), now.Add(12*time.Hour), root, tc.copyOfRoot.cert)
			require.EqualValues(t, 2, serial(t, pair.Certificate()), "the renewal is served")
		})
	}
}

func TestCertificateNeverServesARenewedChainWithAnExpiredIntermediate(t *testing.T) {
	dir := t.TempDir()
	writePair(t, dir, 1)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	var logs bytes.Buffer
	pair.log = slog.New(slog.NewTextHandler(&logs, nil))
	served := pair.Certificate()

	now := time.Now()
	root := newIssuer(t, "root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil)
	intermediate := newIssuer(t, "intermediate", now.Add(-3*time.Hour), now.Add(-time.Hour), &root)
	writeChain(t, dir, 2, now.Add(-time.Minute), now.Add(12*time.Hour), intermediate, intermediate.cert)
	for range 3 {
		require.Same(t, served, pair.Certificate(), "without the CA, the expired intermediate is taken to be needed")
	}
	require.Equal(t, 1, strings.Count(logs.String(), errNeverValid.Error()), "the reason is logged once")

	caFile := writeRoots(t, t.TempDir(), root.cert)
	withCA, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth, RootsFile: caFile})
	require.NoError(t, err)
	require.ErrorContains(t, withCA.Valid(), "certificate has expired or is not yet valid", "the root's chain needs the intermediate")
}

func TestCertificateKeepsTheWorkingPairWhenARejectedRenewalOutlivesItsIssuer(t *testing.T) {
	clock := time.Now()
	root := newIssuer(t, "root", clock.Add(-24*time.Hour), clock.Add(48*time.Hour), nil)
	apps := newConstrainedIssuer(t, "apps intermediate", clock.Add(-time.Hour), clock.Add(time.Hour), &root, ".apps.example.test")
	caFile := writeRoots(t, t.TempDir(), root.cert)
	for name, peer := range map[string]Peer{
		"without the CA": {Usage: x509.ExtKeyUsageServerAuth},
		"with the CA":    {Usage: x509.ExtKeyUsageServerAuth, RootsFile: caFile},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			// The working pair chains to the root the peer trusts, so it stays
			// valid while the renewal is rejected.
			writeChain(t, dir, 1, clock.Add(-time.Minute), clock.Add(12*time.Hour), root)
			pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), peer)
			require.NoError(t, err)
			pair.now = func() time.Time { return clock }
			served := pair.Certificate()
			require.NoError(t, pair.Valid())
			writeLeaf(t, dir, 2, &x509.Certificate{DNSNames: []string{"exporter.test"}, NotBefore: clock.Add(-time.Minute), NotAfter: clock.Add(12 * time.Hour)},
				apps, apps.cert)
			require.Same(t, served, pair.Certificate(), "the issuer may not sign for the name")
			require.NoError(t, pair.Valid(), "the working pair stays ready")

			clock = clock.Add(2 * time.Hour)
			require.Same(t, served, pair.Certificate(), "once the issuer has expired, the renewal is still rejected")
			require.NoError(t, pair.Valid(), "after the issuer has expired, the working pair is still ready")
			clock = clock.Add(-2 * time.Hour)
		})
	}
}

func TestCertificateRequiresTheHostPeersVerify(t *testing.T) {
	now := time.Now()
	root := newIssuer(t, "root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil)
	caFile := writeRoots(t, t.TempDir(), root.cert)
	server := x509.ExtKeyUsageServerAuth
	podIP, podIPv6 := net.IPv4(127, 0, 0, 1), net.IPv6loopback
	for name, tc := range map[string]struct {
		peer     Peer
		dnsNames []string
		ips      []net.IP
		reason   string
	}{
		"a Common Name without names":            {peer: Peer{Usage: server}, reason: errNoHost.Error()},
		"a Common Name without names, with a CA": {peer: Peer{Usage: server, RootsFile: caFile}, reason: errNoHost.Error()},
		"another name than the one verified":     {peer: Peer{Usage: server, ServerName: "exporter.test"}, dnsNames: []string{"other.test"}, reason: "not exporter.test"},
		"another name, with a CA":                {peer: Peer{Usage: server, RootsFile: caFile, ServerName: "exporter.test"}, dnsNames: []string{"other.test"}, reason: "not exporter.test"},
		"the name verified":                      {peer: Peer{Usage: server, ServerName: "exporter.test"}, dnsNames: []string{"exporter.test"}},
		"any name when none is configured":       {peer: Peer{Usage: server}, dnsNames: []string{"other.test"}},
		"no names on a client certificate":       {peer: Peer{Usage: x509.ExtKeyUsageClientAuth}},
		"the Pod IP verified":                    {peer: Peer{Usage: server, IPAddresses: []net.IP{podIP}}, ips: []net.IP{podIP}},
		"another host than the Pod IP": {
			peer: Peer{Usage: server, IPAddresses: []net.IP{podIP}}, dnsNames: []string{"other.test"},
			reason: "for 127.0.0.1 because it doesn't contain any IP SANs",
		},
		"another host than the Pod IP, with a CA": {
			peer: Peer{Usage: server, RootsFile: caFile, IPAddresses: []net.IP{podIP}}, dnsNames: []string{"other.test"},
			reason: "for 127.0.0.1 because it doesn't contain any IP SANs",
		},
		"one of two Pod IPs": {
			peer: Peer{Usage: server, RootsFile: caFile, IPAddresses: []net.IP{podIP, podIPv6}}, ips: []net.IP{podIP}, reason: "not ::1",
		},
		"both Pod IPs": {peer: Peer{Usage: server, RootsFile: caFile, IPAddresses: []net.IP{podIP, podIPv6}}, ips: []net.IP{podIP, podIPv6}},
		"the name verified rather than the Pod IP": {
			peer: Peer{Usage: server, ServerName: "exporter.test", IPAddresses: []net.IP{podIP}}, dnsNames: []string{"exporter.test"},
		},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writePair(t, dir, 1)
			pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), tc.peer)
			require.NoError(t, err)
			var logs bytes.Buffer
			pair.log = slog.New(slog.NewTextHandler(&logs, nil))
			writeLeaf(t, dir, 2, &x509.Certificate{Subject: pkix.Name{CommonName: "exporter.test"}, DNSNames: tc.dnsNames, IPAddresses: tc.ips,
				NotBefore: now.Add(-time.Minute), NotAfter: now.Add(12 * time.Hour)}, root)
			for range 3 {
				require.Equal(t, tc.reason == "", serial(t, pair.Certificate()) == 2)
			}

			first, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), tc.peer)
			require.NoError(t, err)
			if tc.reason == "" {
				require.NoError(t, first.Valid())
				return
			}
			require.Equal(t, 1, strings.Count(logs.String(), tc.reason), "the reason is logged once")
			require.ErrorContains(t, first.Valid(), tc.reason, "a new Pod with this certificate is not ready")
		})
	}
}

func TestCertificateJudgesThePairsAgainWhenTheCAChanges(t *testing.T) {
	now := time.Now()
	oldRoot := newIssuer(t, "old root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil)
	newRoot := newIssuer(t, "new root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil)
	caDir := t.TempDir()
	caFile := writeRoots(t, caDir, oldRoot.cert)
	dir := t.TempDir()
	writeChain(t, dir, 1, now.Add(-time.Minute), now.Add(12*time.Hour), oldRoot)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth, RootsFile: caFile})
	require.NoError(t, err)
	require.NoError(t, pair.Valid())

	writeChain(t, dir, 2, now.Add(-time.Minute), now.Add(12*time.Hour), newRoot)
	require.EqualValues(t, 1, serial(t, pair.Certificate()), "peers do not trust the new root yet")
	writeRoots(t, caDir, oldRoot.cert, newRoot.cert)
	require.EqualValues(t, 2, serial(t, pair.Certificate()), "peers trust it once the CA holds it")

	writeRoots(t, caDir, oldRoot.cert)
	require.ErrorContains(t, pair.Valid(), "unknown authority", "the served pair is judged again with the CA")
}

func TestValidReportsNotReadyWhileTheCAFileCannotBeUsed(t *testing.T) {
	now := time.Now()
	root := newIssuer(t, "root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil)
	caDir := t.TempDir()
	caFile := writeRoots(t, caDir, root.cert)
	dir := t.TempDir()
	writeChain(t, dir, 1, now.Add(-time.Minute), now.Add(12*time.Hour), root)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth, RootsFile: caFile})
	require.NoError(t, err)
	var logs bytes.Buffer
	pair.log = slog.New(slog.NewTextHandler(&logs, nil))
	require.NoError(t, pair.Valid())
	served := pair.Certificate()

	require.NoError(t, os.Remove(caFile))
	require.ErrorContains(t, pair.Valid(), "read CA certificates")
	require.Same(t, served, pair.Certificate(), "the last certificate is served meanwhile")
	writeRoots(t, caDir, root.cert)
	require.NoError(t, pair.Valid(), "the same CA certificates as before are read again")

	require.NoError(t, os.WriteFile(caFile, nil, 0o600))
	writeChain(t, dir, 2, now.Add(-time.Minute), now.Add(12*time.Hour), root)
	for range 3 {
		require.ErrorContains(t, pair.Valid(), "peers cannot verify the served TLS certificate chain: CA certificates "+caFile+" hold no PEM certificate")
		require.Same(t, served, pair.Certificate(), "a renewal waits for usable CA certificates")
	}
	require.Equal(t, 2, strings.Count(logs.String(), "reporting not ready"), "each reason is logged once")

	writeRoots(t, caDir, root.cert)
	require.NoError(t, pair.Valid())
	require.EqualValues(t, 2, serial(t, pair.Certificate()), "the renewal is served once the CA certificates can be used")
}

func TestValidReportsWhenTheCAExpires(t *testing.T) {
	clock := time.Now()
	root := newIssuer(t, "root", clock.Add(-24*time.Hour), clock.Add(time.Hour), nil)
	caFile := writeRoots(t, t.TempDir(), root.cert)
	dir := t.TempDir()
	writeChain(t, dir, 1, clock.Add(-time.Minute), clock.Add(12*time.Hour), root)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth, RootsFile: caFile})
	require.NoError(t, err)
	pair.now = func() time.Time { return clock }
	require.NoError(t, pair.Valid())
	clock = clock.Add(2 * time.Hour)
	require.ErrorContains(t, pair.Valid(), "expired at "+root.cert.NotAfter.UTC().Format(time.RFC3339),
		"peers check the CA's dates too")
}

func TestNewRequiresACACertificateInTheRootsFile(t *testing.T) {
	dir := t.TempDir()
	writePair(t, dir, 1)
	_, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth, RootsFile: filepath.Join(dir, "missing.crt")})
	require.ErrorIs(t, err, fs.ErrNotExist)
	junk := filepath.Join(dir, "junk.crt")
	require.NoError(t, os.WriteFile(junk, []byte("not a certificate"), 0o600))
	_, err = New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth, RootsFile: junk})
	require.ErrorContains(t, err, "hold no PEM certificate")
}

func TestCertificateRequiresTheIssuersNameConstraints(t *testing.T) {
	now := time.Now()
	root := newIssuer(t, "root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil)
	apps := newConstrainedIssuer(t, "apps intermediate", now.Add(-time.Hour), now.Add(24*time.Hour), &root, ".apps.example.test")
	for name, tc := range map[string]struct {
		dnsName  string
		accepted bool
	}{
		"a name the issuer may sign for":     {dnsName: "exporter.apps.example.test", accepted: true},
		"a name the issuer may not sign for": {dnsName: "exporter.test"},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writePair(t, dir, 1)
			pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
			require.NoError(t, err)
			var logs bytes.Buffer
			pair.log = slog.New(slog.NewTextHandler(&logs, nil))
			writeLeaf(t, dir, 2, &x509.Certificate{DNSNames: []string{tc.dnsName}, NotBefore: now.Add(-time.Minute), NotAfter: now.Add(12 * time.Hour)},
				apps, apps.cert)
			for range 3 {
				require.Equal(t, tc.accepted, serial(t, pair.Certificate()) == 2)
			}

			first, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
			require.NoError(t, err)
			if tc.accepted {
				require.NoError(t, first.Valid())
				return
			}
			require.Equal(t, 1, strings.Count(logs.String(), "is not permitted"), "the reason is logged once")
			require.ErrorContains(t, first.Valid(), `DNS name "exporter.test" is not permitted`, "a new Pod with this chain is not ready")
		})
	}
}

func TestCertificateCountsOnlyTheLeafsIssuingPath(t *testing.T) {
	now := time.Now()
	root := newIssuer(t, "root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil)
	valid := newIssuer(t, "intermediate", now.Add(-time.Hour), now.Add(24*time.Hour), &root)
	notYetValid := newIssuer(t, "intermediate", now.Add(20*time.Minute), now.Add(24*time.Hour), &root)
	expiredUnrelated := newIssuer(t, "unrelated", now.Add(-3*time.Hour), now.Add(-time.Hour), nil)
	validUnrelated := newIssuer(t, "unrelated", now.Add(-time.Hour), now.Add(24*time.Hour), nil)
	for name, tc := range map[string]struct {
		issuer  testIssuer
		bundle  []*x509.Certificate
		renewed bool
	}{
		"an expired certificate off the path does not hold the renewal": {
			issuer: valid, bundle: []*x509.Certificate{expiredUnrelated.cert, valid.cert}, renewed: true,
		},
		"an intermediate listed after an unrelated certificate still counts": {
			issuer: notYetValid, bundle: []*x509.Certificate{validUnrelated.cert, notYetValid.cert}, renewed: false,
		},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writePair(t, dir, 1)
			pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
			require.NoError(t, err)
			pair.now = func() time.Time { return now }
			writeChain(t, dir, 2, now.Add(-time.Minute), now.Add(12*time.Hour), tc.issuer, tc.bundle...)
			require.Equal(t, tc.renewed, serial(t, pair.Certificate()) == 2)
		})
	}
}

func TestCertificateRejectsAChainWithACertificateThatDoesNotParse(t *testing.T) {
	dir := t.TempDir()
	certFile, keyFile := filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key")
	writePair(t, dir, 1)
	appendJunkCertificate(t, certFile)
	_, err := New(certFile, keyFile, Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.ErrorContains(t, err, "parse certificate chain", "a TLS client rejects such a chain")

	writePair(t, dir, 1)
	pair, err := New(certFile, keyFile, Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	parses := countParses(pair)
	served := pair.Certificate()
	writePair(t, dir, 2)
	appendJunkCertificate(t, certFile)
	for range 3 {
		require.Same(t, served, pair.Certificate(), "a renewed chain that does not parse never replaces a valid one")
	}
	require.Equal(t, 1, *parses, "the chain is parsed again only once a file changes")
}

func TestValidWaitsUntilAFirstChainIsValid(t *testing.T) {
	dir := t.TempDir()
	clock := time.Now()
	root := newIssuer(t, "root", clock.Add(-time.Hour), clock.Add(24*time.Hour), nil)
	intermediate := newIssuer(t, "intermediate", clock.Add(20*time.Minute), clock.Add(24*time.Hour), &root)
	writeChain(t, dir, 1, clock.Add(-time.Minute), clock.Add(12*time.Hour), intermediate, intermediate.cert)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	var logs bytes.Buffer
	pair.log = slog.New(slog.NewTextHandler(&logs, nil))
	pair.now = func() time.Time { return clock }

	for range 3 {
		require.ErrorContains(t, pair.Valid(), "not valid until", "the intermediate starts later")
	}
	require.Equal(t, 1, strings.Count(logs.String(), "reporting not ready"), "the reason is logged once")

	clock = clock.Add(20 * time.Minute)
	require.NoError(t, pair.Valid())
	require.Equal(t, 1, strings.Count(logs.String(), "chain is valid"), "the recovery is logged once")
}

func TestValidReportsAnExpiredChainUntilARenewalIsServed(t *testing.T) {
	dir := t.TempDir()
	writePairValid(t, dir, 1, time.Now().Add(-3*time.Hour), time.Now().Add(-time.Hour))
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	require.ErrorContains(t, pair.Valid(), "expired at")

	writePair(t, dir, 2)
	require.NoError(t, pair.Valid(), "the renewed pair is served, and it is valid")
	require.EqualValues(t, 2, serial(t, pair.Certificate()))
}

func TestValidFollowsTheServedPairWhileARenewalWaits(t *testing.T) {
	dir := t.TempDir()
	writePair(t, dir, 1)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	writePairFrom(t, dir, 2, time.Now().Add(20*time.Minute))
	require.NoError(t, pair.Valid(), "the served pair is still valid")
	require.EqualValues(t, 1, serial(t, pair.Certificate()))
}

func TestCertificateUsesAnyValidIssuerOfTheLeaf(t *testing.T) {
	now := time.Now()
	root := newIssuer(t, "root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil)
	valid := newIssuer(t, "intermediate", now.Add(-time.Hour), now.Add(24*time.Hour), &root)
	expiredCrossSign := crossSign(t, valid, now.Add(-3*time.Hour), now.Add(-time.Hour), &root)
	for name, bundle := range map[string][]*x509.Certificate{
		"expired issuer first": {expiredCrossSign.cert, valid.cert},
		"valid issuer first":   {valid.cert, expiredCrossSign.cert},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writePair(t, dir, 1)
			pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
			require.NoError(t, err)
			pair.now = func() time.Time { return now }
			writeChain(t, dir, 2, now.Add(-time.Minute), now.Add(12*time.Hour), valid, bundle...)
			require.EqualValues(t, 2, serial(t, pair.Certificate()), "a peer verifies the leaf through the valid issuer")

			writeChain(t, dir, 3, now.Add(-time.Minute), now.Add(12*time.Hour), valid, bundle...)
			first, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
			require.NoError(t, err)
			first.now = func() time.Time { return now }
			require.NoError(t, first.Valid(), "a new Pod with this chain is ready")
		})
	}
}

func TestCertificateCountsOnlyTheCertificatesThatSignedTheLeafAsIssuers(t *testing.T) {
	now := time.Now()
	root := newIssuer(t, "root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil)
	issuer := newIssuer(t, "intermediate", now.Add(-time.Hour), now.Add(24*time.Hour), &root)
	for name, other := range map[string]testIssuer{
		"another key under the issuer's name": newIssuer(t, "intermediate", now.Add(-time.Hour), now.Add(24*time.Hour), &root),
		"the issuer's key under another name": newIssuerWith(t, "renamed intermediate", now.Add(-time.Hour), now.Add(24*time.Hour), &root, issuer.key, nil),
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writePair(t, dir, 1)
			pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
			require.NoError(t, err)
			pair.now = func() time.Time { return now }
			writeChain(t, dir, 2, now.Add(-time.Minute), now.Add(12*time.Hour), issuer, other.cert)
			require.EqualValues(t, 2, serial(t, pair.Certificate()),
				"the other certificate did not issue the leaf, so with no issuer in the file the leaf is judged alone")
		})
	}
}

func TestValidNamesTheEarliestStartAcrossIssuers(t *testing.T) {
	dir := t.TempDir()
	clock := time.Now()
	root := newIssuer(t, "root", clock.Add(-24*time.Hour), clock.Add(24*time.Hour), nil)
	later := newIssuer(t, "intermediate", clock.Add(20*time.Minute), clock.Add(24*time.Hour), &root)
	expiredCrossSign := crossSign(t, later, clock.Add(-3*time.Hour), clock.Add(-time.Hour), &root)
	writeChain(t, dir, 1, clock.Add(-time.Minute), clock.Add(12*time.Hour), later, expiredCrossSign.cert, later.cert)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	pair.now = func() time.Time { return clock }

	require.ErrorContains(t, pair.Valid(), "not valid until", "one issuer has expired, but the other starts later")
	clock = clock.Add(20 * time.Minute)
	require.NoError(t, pair.Valid())
}

func TestValidReportsTheGapBetweenAnIssuerAndItsSuccessor(t *testing.T) {
	dir := t.TempDir()
	clock := time.Now()
	root := newIssuer(t, "root", clock.Add(-24*time.Hour), clock.Add(48*time.Hour), nil)
	current := newIssuer(t, "intermediate", clock.Add(-time.Hour), clock.Add(time.Hour), &root)
	successor := crossSign(t, current, clock.Add(2*time.Hour), clock.Add(24*time.Hour), &root)
	writeChain(t, dir, 1, clock.Add(-time.Minute), clock.Add(12*time.Hour), current, current.cert, successor.cert)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	pair.now = func() time.Time { return clock }
	require.NoError(t, pair.Valid())

	clock = current.cert.NotAfter
	require.NoError(t, pair.Valid(), "the issuer is valid up to its NotAfter")
	clock = clock.Add(time.Second)
	require.ErrorContains(t, pair.Valid(), "not valid until "+successor.cert.NotBefore.UTC().Format(time.RFC3339),
		"the issuer has expired, and its successor has not started")
	clock = successor.cert.NotBefore
	require.NoError(t, pair.Valid())
}

func TestValidReportsACertificateThatEndsBeforeItsIssuerStarts(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	root := newIssuer(t, "root", now.Add(-24*time.Hour), now.Add(48*time.Hour), nil)
	later := newIssuer(t, "intermediate", now.Add(24*time.Hour), now.Add(48*time.Hour), &root)
	writeChain(t, dir, 1, now.Add(-time.Minute), now.Add(12*time.Hour), later, later.cert)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err)
	pair.now = func() time.Time { return now }
	require.ErrorIs(t, pair.Valid(), errNeverValid)
}

func TestCertificateRequiresTheUsagePeersVerify(t *testing.T) {
	now := time.Now()
	root := newIssuer(t, "root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil)
	plain := newIssuer(t, "intermediate", now.Add(-time.Hour), now.Add(24*time.Hour), &root)
	clientOnly := newIssuerWith(t, "client intermediate", now.Add(-time.Hour), now.Add(24*time.Hour), &root, nil,
		[]x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth})
	server, client, anyUsage := x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth, x509.ExtKeyUsageAny
	for name, tc := range map[string]struct {
		usage    x509.ExtKeyUsage
		leaf     []x509.ExtKeyUsage
		issuer   testIssuer
		accepted bool
	}{
		"a server certificate for client authentication only": {usage: server, leaf: []x509.ExtKeyUsage{client}, issuer: plain},
		"a server certificate for server authentication":      {usage: server, leaf: []x509.ExtKeyUsage{server, client}, issuer: plain, accepted: true},
		"a server certificate for any usage":                  {usage: server, leaf: []x509.ExtKeyUsage{anyUsage}, issuer: plain, accepted: true},
		"a server certificate without usages":                 {usage: server, issuer: plain, accepted: true},
		"an intermediate for client authentication only":      {usage: server, issuer: clientOnly},
		"a client certificate for server authentication only": {usage: client, leaf: []x509.ExtKeyUsage{server}, issuer: plain},
		"a client certificate for client authentication":      {usage: client, leaf: []x509.ExtKeyUsage{client}, issuer: plain, accepted: true},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writePair(t, dir, 1)
			pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: tc.usage})
			require.NoError(t, err)
			var logs bytes.Buffer
			pair.log = slog.New(slog.NewTextHandler(&logs, nil))
			parses := countParses(pair)
			writeChainWith(t, dir, 2, now.Add(-time.Minute), now.Add(12*time.Hour), tc.leaf, tc.issuer, tc.issuer.cert)
			for range 3 {
				require.Equal(t, tc.accepted, serial(t, pair.Certificate()) == 2)
			}
			require.Equal(t, 1, *parses, "the renewed pair is parsed once")
			if !tc.accepted {
				require.Equal(t, 1, strings.Count(logs.String(), "verify for "+usageName(tc.usage)), "the reason is logged once")
				require.Contains(t, logs.String(), "incompatible key usage")
			}
		})
	}
}

func TestValidRejectsAFirstCertificateForAnotherUsage(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	root := newIssuer(t, "root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil)
	writeChainWith(t, dir, 1, now.Add(-time.Minute), now.Add(12*time.Hour), []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}, root)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), Peer{Usage: x509.ExtKeyUsageServerAuth})
	require.NoError(t, err, "with no earlier pair, it is still served")
	require.ErrorContains(t, pair.Valid(), "verify for server authentication: x509: certificate specifies an incompatible key usage")

	writeChainWith(t, dir, 2, now.Add(-time.Minute), now.Add(12*time.Hour), []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, root)
	require.NoError(t, pair.Valid(), "a renewal for server authentication makes it ready")
}

// countParses makes pair count the key pairs it parses.
func countParses(pair *Reloader) *int {
	parses := 0
	pair.parse = func(certPEM, keyPEM []byte) (tls.Certificate, error) {
		parses++
		return tls.X509KeyPair(certPEM, keyPEM)
	}
	return &parses
}

// writePair writes a self-signed tls.crt, valid from a minute ago, and its
// tls.key into dir.
func writePair(t *testing.T, dir string, serial int64) {
	t.Helper()
	writePairFrom(t, dir, serial, time.Now().Add(-time.Minute))
}

// writePairFrom writes a self-signed tls.crt valid for two hours from
// notBefore and its tls.key into dir.
func writePairFrom(t *testing.T, dir string, serial int64, notBefore time.Time) {
	t.Helper()
	writePairValid(t, dir, serial, notBefore, notBefore.Add(2*time.Hour))
}

// writePairValid writes a self-signed tls.crt valid from notBefore to notAfter
// and its tls.key into dir.
func writePairValid(t *testing.T, dir string, serial int64, notBefore, notAfter time.Time) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	writePairValidWithKey(t, dir, serial, notBefore, notAfter, key)
}

// writePairWithKey is writePair for key.
func writePairWithKey(t *testing.T, dir string, serial int64, key *ecdsa.PrivateKey) {
	t.Helper()
	writePairValidWithKey(t, dir, serial, time.Now().Add(-time.Minute), time.Now().Add(time.Hour), key)
}

// p224Key returns a key that x509 parses and crypto/tls cannot sign with.
func p224Key(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P224(), rand.Reader)
	require.NoError(t, err)
	return key
}

// writePairValidWithKey is writePairValid for key.
func writePairValidWithKey(t *testing.T, dir string, serial int64, notBefore, notAfter time.Time, key *ecdsa.PrivateKey) {
	t.Helper()
	template := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		Subject:      pkix.Name{CommonName: "tlskeypair test"},
		DNSNames:     []string{"exporter.test"},
		NotBefore:    notBefore,
		NotAfter:     notAfter,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	require.NoError(t, err)
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "tls.crt"), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "tls.key"), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}), 0o600))
}

func serial(t *testing.T, cert *tls.Certificate) int64 {
	t.Helper()
	leaf, err := x509.ParseCertificate(cert.Certificate[0])
	require.NoError(t, err)
	return leaf.SerialNumber.Int64()
}

// newIssuer returns a CA named name, valid from notBefore to notAfter, that
// parent signs, or that signs itself when parent is nil.
func newIssuer(t *testing.T, name string, notBefore, notAfter time.Time, parent *testIssuer) testIssuer {
	t.Helper()
	return newIssuerWith(t, name, notBefore, notAfter, parent, nil, nil)
}

// crossSign returns another certificate for issuer's name and key, valid from
// notBefore to notAfter: a second issuer of everything issuer signs.
func crossSign(t *testing.T, issuer testIssuer, notBefore, notAfter time.Time, parent *testIssuer) testIssuer {
	t.Helper()
	return newIssuerWith(t, issuer.cert.Subject.CommonName, notBefore, notAfter, parent, issuer.key, nil)
}

// newIssuerWith is newIssuer for a given key, or a new one when key is nil,
// and extended key usages, or none.
func newIssuerWith(t *testing.T, name string, notBefore, notAfter time.Time, parent *testIssuer, key *ecdsa.PrivateKey, usages []x509.ExtKeyUsage) testIssuer {
	t.Helper()
	if key == nil {
		var err error
		key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		require.NoError(t, err)
	}
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(time.Now().UnixNano()),
		Subject:               pkix.Name{CommonName: name},
		NotBefore:             notBefore,
		NotAfter:              notAfter,
		IsCA:                  true,
		KeyUsage:              x509.KeyUsageCertSign,
		ExtKeyUsage:           usages,
		BasicConstraintsValid: true,
	}
	signer, signerKey := template, key
	if parent != nil {
		signer, signerKey = parent.cert, parent.key
	}
	der, err := x509.CreateCertificate(rand.Reader, template, signer, &key.PublicKey, signerKey)
	require.NoError(t, err)
	cert, err := x509.ParseCertificate(der)
	require.NoError(t, err)
	return testIssuer{cert: cert, key: key}
}

// newConstrainedIssuer is newIssuer for a CA that may sign only for names
// under permitted.
func newConstrainedIssuer(t *testing.T, name string, notBefore, notAfter time.Time, parent *testIssuer, permitted ...string) testIssuer {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(time.Now().UnixNano()),
		Subject:               pkix.Name{CommonName: name},
		NotBefore:             notBefore,
		NotAfter:              notAfter,
		IsCA:                  true,
		KeyUsage:              x509.KeyUsageCertSign,
		BasicConstraintsValid: true,
		PermittedDNSDomains:   permitted,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, parent.cert, &key.PublicKey, parent.key)
	require.NoError(t, err)
	cert, err := x509.ParseCertificate(der)
	require.NoError(t, err)
	return testIssuer{cert: cert, key: key}
}

// writeChain writes into dir a tls.crt holding a leaf, valid from notBefore to
// notAfter and signed by issuer, followed by bundle, and the leaf's tls.key.
func writeChain(t *testing.T, dir string, serial int64, notBefore, notAfter time.Time, issuer testIssuer, bundle ...*x509.Certificate) {
	t.Helper()
	writeChainWith(t, dir, serial, notBefore, notAfter, nil, issuer, bundle...)
}

// writeChainWith is writeChain for a leaf with extended key usages, or none.
func writeChainWith(t *testing.T, dir string, serial int64, notBefore, notAfter time.Time, usages []x509.ExtKeyUsage, issuer testIssuer, bundle ...*x509.Certificate) {
	t.Helper()
	writeLeaf(t, dir, serial, &x509.Certificate{DNSNames: []string{"exporter.test"}, NotBefore: notBefore, NotAfter: notAfter, ExtKeyUsage: usages},
		issuer, bundle...)
}

// writeLeaf writes into dir a tls.crt holding a leaf from template, given
// serial and signed by issuer, followed by bundle, and the leaf's tls.key.
func writeLeaf(t *testing.T, dir string, serial int64, template *x509.Certificate, issuer testIssuer, bundle ...*x509.Certificate) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	template.SerialNumber = big.NewInt(serial)
	template.Subject = pkix.Name{CommonName: "tlskeypair test"}
	der, err := x509.CreateCertificate(rand.Reader, template, issuer.cert, &key.PublicKey, issuer.key)
	require.NoError(t, err)
	chain := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	for _, cert := range bundle {
		chain = append(chain, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})...)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "tls.crt"), chain, 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "tls.key"), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}), 0o600))
}

// writeRoots writes certs to ca.crt in dir and returns its path.
func writeRoots(t *testing.T, dir string, certs ...*x509.Certificate) string {
	t.Helper()
	var contents []byte
	for _, c := range certs {
		contents = append(contents, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c.Raw})...)
	}
	path := filepath.Join(dir, "ca.crt")
	require.NoError(t, os.WriteFile(path, contents, 0o600))
	return path
}

// appendJunkCertificate appends a CERTIFICATE block that does not parse.
func appendJunkCertificate(t *testing.T, certFile string) {
	t.Helper()
	file, err := os.OpenFile(certFile, os.O_APPEND|os.O_WRONLY, 0)
	require.NoError(t, err)
	_, err = file.Write(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("not a certificate")}))
	require.NoError(t, errors.Join(err, file.Close()))
}
