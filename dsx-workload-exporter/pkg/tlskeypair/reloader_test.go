// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package tlskeypair

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"io/fs"
	"log/slog"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestNewNamesTheFilesThatFailToLoad(t *testing.T) {
	dir, other := t.TempDir(), t.TempDir()
	writePair(t, dir, 1)
	writePair(t, other, 2)
	certFile, keyFile := filepath.Join(dir, "tls.crt"), filepath.Join(other, "tls.key")
	_, err := New(certFile, keyFile)
	require.ErrorContains(t, err, certFile)
	require.ErrorContains(t, err, keyFile)

	missing := filepath.Join(t.TempDir(), "tls.key")
	_, err = New(certFile, missing)
	require.ErrorIs(t, err, fs.ErrNotExist)
	require.ErrorContains(t, err, missing)
}

func TestCertificateKeepsLastPairUntilBothFilesChange(t *testing.T) {
	for first, second := range map[string]string{"tls.crt": "tls.key", "tls.key": "tls.crt"} {
		t.Run(first+" replaced first", func(t *testing.T) {
			dir := t.TempDir()
			writePair(t, dir, 1)
			pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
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
	pair, err := New(filepath.Join(dir, "tls.crt"), keyFile)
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
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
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

func TestCertificateServesARenewedCertificateOnceItIsValid(t *testing.T) {
	dir := t.TempDir()
	writePair(t, dir, 1)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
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
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
	require.NoError(t, err)
	require.EqualValues(t, 1, serial(t, pair.Certificate()), "with no earlier pair there is nothing else to serve")
}

func TestCertificateKeepsServingWhenTheRenewedCertificateHasExpired(t *testing.T) {
	dir := t.TempDir()
	writePair(t, dir, 1)
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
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
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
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
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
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
	pair, err := New(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
	require.NoError(t, err)
	require.EqualValues(t, 1, serial(t, pair.Certificate()), "with no earlier pair there is nothing else to serve")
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
	template := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		Subject:      pkix.Name{CommonName: "tlskeypair test"},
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
