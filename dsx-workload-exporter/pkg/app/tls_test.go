// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package app

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/store"
)

type testCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
	pool *x509.CertPool
}

func TestServerTLSConfigRejectsUnusablePair(t *testing.T) {
	ca := newTestCA(t)
	certFile, keyFile := ca.writeServingPair(t, t.TempDir(), 2)
	_, otherKey := ca.writeServingPair(t, t.TempDir(), 3)
	for name, files := range map[string][2]string{
		"missing certificate": {filepath.Join(t.TempDir(), "tls.crt"), keyFile},
		"missing key":         {certFile, filepath.Join(t.TempDir(), "tls.key")},
		"mismatched key":      {certFile, otherKey},
	} {
		t.Run(name, func(t *testing.T) {
			_, _, err := ServerTLSConfig(files[0], files[1], Scrape{})
			require.ErrorContains(t, err, "load metrics TLS certificate")
		})
	}
}

func TestApplicationServesTLSWithRenewedCertificate(t *testing.T) {
	ca := newTestCA(t)
	dir := t.TempDir()
	certFile, keyFile := ca.writeServingPair(t, dir, 2)
	tlsConfig, tlsValid, err := ServerTLSConfig(certFile, keyFile, Scrape{})
	require.NoError(t, err)
	address := startTLSApplication(t, tlsConfig, tlsValid)

	get := func(scheme string) *http.Response {
		t.Helper()
		client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
			TLSClientConfig:   &tls.Config{RootCAs: ca.pool, MinVersion: tls.VersionTLS12},
			DisableKeepAlives: true,
		}}
		resp, err := client.Get(scheme + "://" + address + "/healthz")
		require.NoError(t, err)
		require.NoError(t, resp.Body.Close())
		return resp
	}

	resp := get("https")
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.EqualValues(t, 2, resp.TLS.PeerCertificates[0].SerialNumber.Int64())
	require.Equal(t, http.StatusBadRequest, get("http").StatusCode, "plain HTTP must not be served")

	renewedCert, renewedKey := ca.writeServingPair(t, t.TempDir(), 3)
	require.NoError(t, os.Rename(renewedCert, certFile))
	resp = get("https")
	require.EqualValues(t, 2, resp.TLS.PeerCertificates[0].SerialNumber.Int64(), "a certificate without its key must not replace the served pair")
	require.NoError(t, os.Rename(renewedKey, keyFile))
	resp = get("https")
	require.EqualValues(t, 3, resp.TLS.PeerCertificates[0].SerialNumber.Int64(), "a new connection must use the renewed certificate")
}

func TestApplicationKeepsServingWhenTheRenewedKeyCannotCompleteAHandshake(t *testing.T) {
	ca := newTestCA(t)
	dir := t.TempDir()
	certFile, keyFile := ca.writeServingPair(t, dir, 2)
	tlsConfig, tlsValid, err := ServerTLSConfig(certFile, keyFile, Scrape{})
	require.NoError(t, err)
	address := startTLSApplication(t, tlsConfig, tlsValid)

	key, err := ecdsa.GenerateKey(elliptic.P224(), rand.Reader)
	require.NoError(t, err)
	template := &x509.Certificate{
		SerialNumber: big.NewInt(3),
		Subject:      pkix.Name{CommonName: "dsx-workload-exporter"},
		IPAddresses:  []net.IP{net.IPv4(127, 0, 0, 1)},
		NotBefore:    time.Now().Add(-time.Minute),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, ca.cert, &key.PublicKey, ca.key)
	require.NoError(t, err)
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(certFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600))
	require.NoError(t, os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}), 0o600))

	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: ca.pool, MinVersion: tls.VersionTLS12}, DisableKeepAlives: true,
	}}
	for _, path := range []string{"/healthz", "/readyz"} {
		resp, err := client.Get("https://" + address + path)
		require.NoError(t, err, "the working certificate is still served for %s", path)
		require.Equal(t, http.StatusOK, resp.StatusCode, path)
		require.EqualValues(t, 2, resp.TLS.PeerCertificates[0].SerialNumber.Int64(), path)
		require.NoError(t, resp.Body.Close())
	}
}

func TestReadinessRequiresAValidServingCertificate(t *testing.T) {
	ca := newTestCA(t)
	dir := t.TempDir()
	certFile, keyFile := ca.writeServingPairValid(t, dir, 2, time.Now().Add(-2*time.Hour), time.Now().Add(-time.Hour))
	tlsConfig, tlsValid, err := ServerTLSConfig(certFile, keyFile, Scrape{})
	require.NoError(t, err, "with no earlier pair, an expired one is still served")
	address := startTLSApplication(t, tlsConfig, tlsValid)

	// Like the kubelet's HTTPS probe, this client does not verify the certificate.
	readyz := func() (int, string) {
		t.Helper()
		client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
			TLSClientConfig:   &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12}, //nolint:gosec // as the kubelet probes
			DisableKeepAlives: true,
		}}
		resp, err := client.Get("https://" + address + "/readyz")
		require.NoError(t, err)
		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		require.NoError(t, resp.Body.Close())
		return resp.StatusCode, string(body)
	}
	code, body := readyz()
	require.Equal(t, http.StatusServiceUnavailable, code, "a Pod serving an expired certificate must not be ready")
	require.Contains(t, body, "expired at")

	renewedCert, renewedKey := ca.writeServingPair(t, t.TempDir(), 3)
	require.NoError(t, os.Rename(renewedCert, certFile))
	require.NoError(t, os.Rename(renewedKey, keyFile))
	code, _ = readyz()
	require.Equal(t, http.StatusOK, code, "a valid renewed pair makes the Pod ready")
}

func TestReadinessAgreesWithAClientThatVerifiesTheChain(t *testing.T) {
	now := time.Now()
	root := issueCA(t, "root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil, nil)
	oldRoot := issueCA(t, "old root", now.Add(-30*24*time.Hour), now.Add(48*time.Hour), nil, nil)
	expiredCopyOfRoot := issueCA(t, "root", now.Add(-20*24*time.Hour), now.Add(-3*time.Hour), &oldRoot, root.key)
	futureCopyOfRoot := issueCA(t, "root", now.Add(20*time.Minute), now.Add(48*time.Hour), &oldRoot, root.key)
	notYetValid := issueCA(t, "intermediate", now.Add(20*time.Minute), now.Add(24*time.Hour), &root, nil)
	apps := issueCA(t, "apps intermediate", now.Add(-time.Hour), now.Add(24*time.Hour), &root, nil, ".apps.example.test")
	caFile := filepath.Join(t.TempDir(), "ca.crt")
	require.NoError(t, os.WriteFile(caFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: root.cert.Raw}), 0o600))
	server := []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}
	for name, tc := range map[string]struct {
		issuer   testCA
		host     string // the name the client verifies, and the leaf's name unless dnsName is set
		dnsName  string
		noNames  bool
		noIP     bool // the leaf does not name 127.0.0.1, the address the client connects to
		usages   []x509.ExtKeyUsage
		bundle   []*x509.Certificate
		verified bool
		// readyWithoutCA is readiness when the exporter knows neither the CA
		// nor the name. It differs from verified only where those decide.
		readyWithoutCA bool
		// verifiedByIP is whether a client that, like Prometheus without a
		// serverName, verifies the IP address it connects to accepts the
		// chain, and so readiness when the exporter knows that address.
		verifiedByIP bool
	}{
		"a certificate the trusted root issued": {issuer: root, usages: server, verified: true, readyWithoutCA: true, verifiedByIP: true},
		"an expired cross-signed copy of the trusted root": {
			issuer: root, usages: server, bundle: []*x509.Certificate{expiredCopyOfRoot.cert}, verified: true, verifiedByIP: true,
		},
		"a cross-signed copy of the trusted root that is not valid yet": {
			issuer: root, usages: server, bundle: []*x509.Certificate{futureCopyOfRoot.cert}, verified: true, verifiedByIP: true,
		},
		"an intermediate that is not valid yet": {issuer: notYetValid, usages: server, bundle: []*x509.Certificate{notYetValid.cert}},
		"a name the intermediate may sign for": {
			issuer: apps, host: "exporter.apps.example.test", usages: server, bundle: []*x509.Certificate{apps.cert}, verified: true, readyWithoutCA: true,
			verifiedByIP: true,
		},
		"a name the intermediate may not sign for":     {issuer: apps, usages: server, bundle: []*x509.Certificate{apps.cert}},
		"a certificate for client authentication only": {issuer: root, usages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}},
		"a Common Name without names":                  {issuer: root, noNames: true, usages: server},
		"another name than the one Prometheus verifies": {
			issuer: root, dnsName: "other.test", usages: server, readyWithoutCA: true, verifiedByIP: true,
		},
		"another host than the Pod IP Prometheus scrapes": {issuer: root, dnsName: "other.test", noIP: true, usages: server, readyWithoutCA: true},
	} {
		if tc.host == "" {
			tc.host = "exporter.test"
		}
		for mode, scrape := range map[string]Scrape{
			"with the scrape CA and name":       {CAFile: caFile, ServerName: tc.host},
			"with the scrape CA and the Pod IP": {CAFile: caFile, IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)}},
			"without them":                      {},
		} {
			t.Run(name+"/"+mode, func(t *testing.T) {
				template := &x509.Certificate{
					SerialNumber: big.NewInt(2),
					Subject:      pkix.Name{CommonName: tc.host},
					NotBefore:    now.Add(-time.Minute),
					NotAfter:     now.Add(time.Hour),
					KeyUsage:     x509.KeyUsageDigitalSignature,
					ExtKeyUsage:  tc.usages,
				}
				if !tc.noNames {
					template.DNSNames = []string{tc.host}
					if tc.dnsName != "" {
						template.DNSNames = []string{tc.dnsName}
					}
					if !tc.noIP {
						template.IPAddresses = []net.IP{net.IPv4(127, 0, 0, 1)}
					}
				}
				certFile, keyFile := tc.issuer.writeLeaf(t, t.TempDir(), template, tc.bundle...)
				tlsConfig, tlsValid, err := ServerTLSConfig(certFile, keyFile, scrape)
				require.NoError(t, err)
				address := startTLSApplication(t, tlsConfig, tlsValid)

				// Like the kubelet's HTTPS probe, this client does not verify the
				// certificate. Like Prometheus, the other one trusts only the root
				// and verifies the host name, or without one the IP address it
				// connects to.
				probe := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
					TLSClientConfig:   &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12}, //nolint:gosec // as the kubelet probes
					DisableKeepAlives: true,
				}}
				resp, err := probe.Get("https://" + address + "/readyz")
				require.NoError(t, err)
				require.NoError(t, resp.Body.Close())
				serverName := tc.host
				if scrape.IPAddresses != nil {
					serverName = ""
				}
				scraper := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
					TLSClientConfig:   &tls.Config{RootCAs: root.pool, ServerName: serverName, MinVersion: tls.VersionTLS12},
					DisableKeepAlives: true,
				}}
				scraped, scrapeErr := scraper.Get("https://" + address + "/healthz")
				if scrapeErr == nil {
					require.NoError(t, scraped.Body.Close())
				}

				verified, ready := tc.verified, tc.verified
				switch mode {
				case "with the scrape CA and the Pod IP":
					verified, ready = tc.verifiedByIP, tc.verifiedByIP
				case "without them":
					ready = tc.readyWithoutCA
				}
				require.Equal(t, verified, scrapeErr == nil, "the verifying client: %v", scrapeErr)
				require.Equal(t, ready, resp.StatusCode == http.StatusOK, "readiness")
			})
		}
	}
}

func TestReadinessAgreesWithAScrapeOfThePodIPAcrossRenewals(t *testing.T) {
	now := time.Now()
	root := issueCA(t, "root", now.Add(-24*time.Hour), now.Add(24*time.Hour), nil, nil)
	caFile := filepath.Join(t.TempDir(), "ca.crt")
	require.NoError(t, os.WriteFile(caFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: root.cert.Raw}), 0o600))
	podIP := net.IPv4(127, 0, 0, 1)
	leaf := func(serial int64, dnsNames []string, ips []net.IP) *x509.Certificate {
		return &x509.Certificate{
			SerialNumber: big.NewInt(serial), Subject: pkix.Name{CommonName: "exporter"}, DNSNames: dnsNames, IPAddresses: ips,
			NotBefore: now.Add(-time.Minute), NotAfter: now.Add(time.Hour),
			KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		}
	}
	dir := t.TempDir()
	certFile, keyFile := root.writeLeaf(t, dir, leaf(2, nil, []net.IP{podIP}))
	tlsConfig, tlsValid, err := ServerTLSConfig(certFile, keyFile, Scrape{CAFile: caFile, IPAddresses: []net.IP{podIP}})
	require.NoError(t, err)
	address := startTLSApplication(t, tlsConfig, tlsValid)

	// Like Prometheus scraping a Pod with no serverName, the client trusts the
	// root and verifies the IP address it connects to.
	scrape := func() (int64, error) {
		client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
			TLSClientConfig:   &tls.Config{RootCAs: root.pool, MinVersion: tls.VersionTLS12},
			DisableKeepAlives: true,
		}}
		resp, err := client.Get("https://" + address + "/healthz")
		if err != nil {
			return 0, err
		}
		require.NoError(t, resp.Body.Close())
		return resp.TLS.PeerCertificates[0].SerialNumber.Int64(), nil
	}
	ready := func() bool {
		probe := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
			TLSClientConfig:   &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12}, //nolint:gosec // as the kubelet probes
			DisableKeepAlives: true,
		}}
		resp, err := probe.Get("https://" + address + "/readyz")
		require.NoError(t, err)
		require.NoError(t, resp.Body.Close())
		return resp.StatusCode == http.StatusOK
	}
	renew := func(template *x509.Certificate) {
		renewedCert, renewedKey := root.writeLeaf(t, t.TempDir(), template)
		require.NoError(t, os.Rename(renewedCert, certFile))
		require.NoError(t, os.Rename(renewedKey, keyFile))
	}
	served, err := scrape()
	require.NoError(t, err)
	require.EqualValues(t, 2, served)
	require.True(t, ready())

	renew(leaf(3, []string{"other.test"}, nil))
	served, err = scrape()
	require.NoError(t, err, "the scrape keeps working")
	require.EqualValues(t, 2, served, "a renewal for another host than the Pod IP is not served")
	require.True(t, ready(), "and the Pod stays ready, as Prometheus can still scrape it")

	renew(leaf(4, []string{"other.test"}, []net.IP{podIP}))
	served, err = scrape()
	require.NoError(t, err)
	require.EqualValues(t, 4, served, "a renewal for the Pod IP is served")
	require.True(t, ready())
}

func TestParsePodIPs(t *testing.T) {
	ips, err := ParsePodIPs("10.244.0.7,fd00::7")
	require.NoError(t, err)
	require.Equal(t, []net.IP{net.ParseIP("10.244.0.7"), net.ParseIP("fd00::7")}, ips)
	for _, list := range []string{"", " ", "10.244.0.7,", "pod"} {
		_, err := ParsePodIPs(list)
		require.Error(t, err, "%q", list)
	}
}

func TestReadinessReportsACAFileThatCannotBeUsed(t *testing.T) {
	ca := newTestCA(t)
	caFile := filepath.Join(t.TempDir(), "ca.crt")
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: ca.cert.Raw})
	require.NoError(t, os.WriteFile(caFile, caPEM, 0o600))
	certFile, keyFile := ca.writeServingPair(t, t.TempDir(), 2)
	tlsConfig, tlsValid, err := ServerTLSConfig(certFile, keyFile, Scrape{CAFile: caFile})
	require.NoError(t, err)
	address := startTLSApplication(t, tlsConfig, tlsValid)

	// Like the kubelet's HTTPS probe, this client does not verify the certificate.
	readyz := func() (int, string) {
		t.Helper()
		client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
			TLSClientConfig:   &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12}, //nolint:gosec // as the kubelet probes
			DisableKeepAlives: true,
		}}
		resp, err := client.Get("https://" + address + "/readyz")
		require.NoError(t, err)
		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		require.NoError(t, resp.Body.Close())
		return resp.StatusCode, string(body)
	}
	code, _ := readyz()
	require.Equal(t, http.StatusOK, code)

	require.NoError(t, os.WriteFile(caFile, nil, 0o600))
	code, body := readyz()
	require.Equal(t, http.StatusServiceUnavailable, code, "Prometheus cannot verify the certificate with an empty CA file")
	require.Contains(t, body, "hold no PEM certificate")
	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: ca.pool, MinVersion: tls.VersionTLS12}, DisableKeepAlives: true,
	}}
	resp, err := client.Get("https://" + address + "/healthz")
	require.NoError(t, err, "the working certificate is still served")
	require.NoError(t, resp.Body.Close())

	require.NoError(t, os.WriteFile(caFile, caPEM, 0o600))
	code, _ = readyz()
	require.Equal(t, http.StatusOK, code, "ready again once the CA file holds the CA")
}

// startTLSApplication serves an application over HTTPS whose runtime is ready,
// and stops it when t ends.
func startTLSApplication(t *testing.T, tlsConfig *tls.Config, tlsValid func() error) string {
	t.Helper()
	runtime := &httpTestRuntime{started: make(chan struct{}), stopped: make(chan struct{})}
	runtime.ready.Store(true)
	application, err := New(Components{Runtime: runtime, Store: store.New(), Definitions: definitionRunner{}})
	require.NoError(t, err)
	application.TLSConfig, application.TLSValid = tlsConfig, tlsValid
	listener := lifecycleListener(t)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- application.ServeListener(ctx, listener) }()
	t.Cleanup(func() {
		cancel()
		select {
		case err := <-done:
			require.NoError(t, err)
		case <-time.After(5 * time.Second):
			t.Error("application did not shut down")
		}
	})
	select {
	case <-runtime.started:
	case <-time.After(5 * time.Second):
		t.Fatal("runtime did not start")
	}
	return listener.Addr().String()
}

func newTestCA(t *testing.T) testCA {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "exporter test CA"},
		NotBefore:             time.Now().Add(-time.Minute),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		KeyUsage:              x509.KeyUsageCertSign,
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	require.NoError(t, err)
	cert, err := x509.ParseCertificate(der)
	require.NoError(t, err)
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	return testCA{cert: cert, key: key, pool: pool}
}

// writeServingPair writes tls.crt and tls.key for 127.0.0.1 into dir.
func (ca testCA) writeServingPair(t *testing.T, dir string, serial int64) (string, string) {
	t.Helper()
	return ca.writeServingPairValid(t, dir, serial, time.Now().Add(-time.Minute), time.Now().Add(time.Hour))
}

// writeServingPairValid is writeServingPair for a certificate valid from
// notBefore to notAfter.
func (ca testCA) writeServingPairValid(t *testing.T, dir string, serial int64, notBefore, notAfter time.Time) (string, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	template := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		Subject:      pkix.Name{CommonName: "dsx-workload-exporter"},
		IPAddresses:  []net.IP{net.IPv4(127, 0, 0, 1)},
		NotBefore:    notBefore,
		NotAfter:     notAfter,
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, ca.cert, &key.PublicKey, ca.key)
	require.NoError(t, err)
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	require.NoError(t, err)
	certFile, keyFile := filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key")
	require.NoError(t, os.WriteFile(certFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600))
	require.NoError(t, os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}), 0o600))
	return certFile, keyFile
}

// issueCA returns a CA named name, valid from notBefore to notAfter, that
// parent signs, or that signs itself when parent is nil. It uses key, or a new
// one when key is nil, and may sign only for names under permitted, if any.
func issueCA(t *testing.T, name string, notBefore, notAfter time.Time, parent *testCA, key *ecdsa.PrivateKey, permitted ...string) testCA {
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
		BasicConstraintsValid: true,
		PermittedDNSDomains:   permitted,
	}
	signer, signerKey := template, key
	if parent != nil {
		signer, signerKey = parent.cert, parent.key
	}
	der, err := x509.CreateCertificate(rand.Reader, template, signer, &key.PublicKey, signerKey)
	require.NoError(t, err)
	cert, err := x509.ParseCertificate(der)
	require.NoError(t, err)
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	return testCA{cert: cert, key: key, pool: pool}
}

// writeLeaf writes into dir a tls.crt holding a certificate from template that
// ca signs, followed by bundle, and its tls.key.
func (ca testCA) writeLeaf(t *testing.T, dir string, template *x509.Certificate, bundle ...*x509.Certificate) (string, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	der, err := x509.CreateCertificate(rand.Reader, template, ca.cert, &key.PublicKey, ca.key)
	require.NoError(t, err)
	chain := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	for _, cert := range bundle {
		chain = append(chain, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})...)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	require.NoError(t, err)
	certFile, keyFile := filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key")
	require.NoError(t, os.WriteFile(certFile, chain, 0o600))
	require.NoError(t, os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}), 0o600))
	return certFile, keyFile
}
