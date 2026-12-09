//go:build e2e

// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package e2e

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	"github.com/prometheus/common/expfmt"
	"github.com/prometheus/common/model"
)

const (
	tlsRelease    = "exporter-e2e-tls"
	tlsServerName = "dsx-workload-exporter." + tlsRelease + ".svc"
)

type testCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
}

var _ = Describe("HTTPS scrape", Serial, Ordered, func() {
	var ca testCA
	var trusted, unrelated *x509.CertPool
	var address string

	BeforeAll(func() {
		By("uninstalling the HTTPS exporter of an earlier run, so its Pod's memory is free for the new one")
		// Uninstalled before the spec rather than after it, so a failed run keeps its
		// Pods for inspection. Foreground deletion makes --wait cover the Pods too.
		uninstallCtx, cancelUninstall := context.WithTimeout(context.Background(), 3*time.Minute)
		defer cancelUninstall()
		out, err := exec.CommandContext(uninstallCtx, "helm", "uninstall", tlsRelease, "--namespace", tlsRelease,
			"--ignore-not-found", "--wait", "--cascade", "foreground", "--timeout", "2m").CombinedOutput()
		Expect(err).NotTo(HaveOccurred(), string(out))

		By("generating a CA, a serving certificate for the exporter Service and an unrelated CA")
		ca = newTestCA()
		trusted, unrelated = ca.pool(), newTestCA().pool()

		By("installing an exporter that serves HTTPS from a TLS Secret")
		applyTLSSecret(ca.servingPair(tlsServerName))
		harness := filepath.Join("..", "..", "..", "hack", "e2e", "dsx-workload-exporter")
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		out, err = exec.CommandContext(ctx, "bash", filepath.Join(harness, "install.sh"),
			tlsRelease, tlsRelease, filepath.Join(harness, "values.yaml"),
			"--set", "exporter.metrics.delivery.prometheus.tls.existingSecret=dsx-exporter-tls",
			"--set", "exporter.selection.namespaceSelector.matchLabels.exporter-e2e-shard=tls",
			"--set", "exporter.resources.requests.memory=128Mi",
		).CombinedOutput()
		Expect(err).NotTo(HaveOccurred(), string(out))

		By("forwarding a local port to the exporter Service")
		address = portForward(tlsRelease)
	})

	It("serves metrics over HTTPS that verify only against the test CA", func() {
		By("checking liveness and readiness over HTTPS")
		for _, path := range []string{"/healthz", "/readyz"} {
			_, err := httpsGet(address, path, trusted)
			Expect(err).NotTo(HaveOccurred())
		}

		By("creating a Pod for the HTTPS exporter to observe")
		submitWorkload("tls")
		uid := strings.TrimSpace(command("", "get", "pod", "scraped", "-n", "exporter-workloads-tls", "-o", "jsonpath={.metadata.uid}"))

		By("scraping /metrics with the test CA")
		eventually("Pod info over HTTPS", func() bool {
			body, err := httpsGet(address, "/metrics", trusted)
			if err != nil {
				fmt.Fprintf(GinkgoWriter, "retrying HTTPS scrape: %v\n", err)
				return false
			}
			parser := expfmt.NewTextParser(model.UTF8Validation)
			fs, err := parser.TextToMetricFamilies(strings.NewReader(body))
			Expect(err).NotTo(HaveOccurred(), "parse metrics")
			return hasSingleGauge(matching(fs, "dsx_workload_pod_info", map[string]string{"pod_uid": uid, "workload_uid": uid}), 1)
		})

		By("rejecting the exporter's certificate when only an unrelated CA is trusted")
		_, err := httpsGet(address, "/metrics", unrelated)
		var unknownAuthority x509.UnknownAuthorityError
		Expect(errors.As(err, &unknownAuthority)).To(BeTrue(), "expected an unknown authority error, got %v", err)
	})

	It("keeps a new Pod unready until it serves a valid certificate", func() {
		By("writing a serving certificate that is not valid until tomorrow")
		// Far enough ahead that 503 is the only right answer however long the
		// replacement Pod takes; the test makes the certificate valid itself.
		applyTLSSecret(ca.servingPairFrom(tlsServerName, time.Now().Add(24*time.Hour)))

		By("replacing the exporter Pod, so the new one starts with that certificate")
		old := exporterPod()
		command("", "delete", "pod", old, "-n", tlsRelease, "--wait=true", "--timeout=2m")
		var pod string
		eventually("a running replacement exporter Pod", func() bool {
			pod = exporterPod()
			if pod == "" || pod == old {
				return false
			}
			started, err := kubectl("", "get", "pod", pod, "-n", tlsRelease, "-o", "jsonpath={.status.containerStatuses[0].state.running.startedAt}")
			return err == nil && started != ""
		})
		// A started container may not listen yet, and kubectl port-forward
		// exits when it cannot reach the Pod, so each request may need a new
		// one. Pod readiness cannot be awaited: the certificate keeps it unready.
		forwarded := &forward{namespace: tlsRelease, start: startPortForward}
		DeferCleanup(forwarded.close)
		eventually("the new Pod's listener answering /healthz", func() bool {
			return forwarded.retry("/healthz", func(address string) error {
				code, _, err := probe(address, "/healthz")
				if err == nil && code != http.StatusOK {
					err = fmt.Errorf("status %d", code)
				}
				return err
			})
		})

		By("checking that the certificate is the reason the new Pod is not ready")
		eventually("/readyz naming the certificate's start time", func() bool {
			var code int
			var body string
			return forwarded.retry("/readyz", func(address string) (err error) {
				code, body, err = probe(address, "/readyz")
				return err
			}) && code == http.StatusServiceUnavailable && strings.Contains(body, "not valid until")
		})
		Expect(podReady(pod)).To(BeFalse(), "the kubelet must not count the Pod as ready")

		By("writing a valid certificate, which the running Pod reads from the updated Secret")
		applyTLSSecret(ca.servingPair(tlsServerName))
		// The kubelet updates a mounted Secret on its sync period, about a minute.
		Eventually(func() bool { return podReady(pod) }, 3*time.Minute, time.Second).Should(BeTrue(),
			"the Pod ready once it serves the valid certificate")
		eventually("the served certificate verifying against the test CA", func() bool {
			return forwarded.retry("/readyz with verification", func(address string) error {
				_, err := httpsGet(address, "/readyz", trusted)
				return err
			})
		})
	})
})

// applyTLSSecret creates the HTTPS release's namespace and writes its TLS Secret.
func applyTLSSecret(certPEM, keyPEM []byte) {
	GinkgoHelper()
	command(fmt.Sprintf(`apiVersion: v1
kind: Namespace
metadata:
  name: %[1]s
---
apiVersion: v1
kind: Secret
metadata:
  name: dsx-exporter-tls
  namespace: %[1]s
type: kubernetes.io/tls
data:
  tls.crt: %[2]s
  tls.key: %[3]s
`, tlsRelease, base64.StdEncoding.EncodeToString(certPEM), base64.StdEncoding.EncodeToString(keyPEM)), "apply", "-f", "-")
}

// exporterPod returns the name of the HTTPS release's exporter Pod that is not
// being deleted, or "" while there is none.
func exporterPod() string {
	GinkgoHelper()
	out := command("", "get", "pods", "-n", tlsRelease, "-l", "app.kubernetes.io/name=dsx-workload-exporter,app.kubernetes.io/instance="+tlsRelease,
		"-o", `go-template={{range .items}}{{if not .metadata.deletionTimestamp}}{{.metadata.name}}{{"\n"}}{{end}}{{end}}`)
	names := strings.Fields(out)
	Expect(len(names)).To(BeNumerically("<=", 1), "expected at most one exporter Pod, got %v", names)
	if len(names) == 0 {
		return ""
	}
	return names[0]
}

func podReady(pod string) bool {
	GinkgoHelper()
	return command("", "get", "pod", pod, "-n", tlsRelease, "-o", `jsonpath={.status.conditions[?(@.type=="Ready")].status}`) == "True"
}

// probe gets path over HTTPS without verifying the certificate, as the kubelet's
// HTTPS probe does, and returns the status code and body.
func probe(address, path string) (int, string, error) {
	client := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12}, //nolint:gosec // as the kubelet probes
	}}
	defer client.CloseIdleConnections()
	resp, err := client.Get("https://" + address + path)
	if err != nil {
		return 0, "", err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	return resp.StatusCode, string(body), err
}

// portForwardStartup bounds how long kubectl may take to report its first
// forwarded address.
const portForwardStartup = 30 * time.Second

// portForward forwards a free local port to the exporter Service in namespace
// and returns the address kubectl opened, IPv4 or IPv6.
func portForward(namespace string) string {
	GinkgoHelper()
	address, stop, err := startPortForward(namespace)
	Expect(err).NotTo(HaveOccurred())
	DeferCleanup(stop)
	return address
}

// startPortForward starts a kubectl port-forward to the exporter Service in
// namespace and returns the address it opened and a function that stops it.
func startPortForward(namespace string) (string, func(), error) {
	cmd := exec.Command("kubectl", "port-forward", "-n", namespace, "service/dsx-workload-exporter", ":8080")
	var stderr lockedBuffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return "", nil, err
	}
	if err := cmd.Start(); err != nil {
		return "", nil, err
	}
	stop := func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}
	output := bufio.NewReader(stdout)
	type firstLine struct {
		text string
		err  error
	}
	read := make(chan firstLine, 1)
	go func() {
		text, err := output.ReadString('\n')
		read <- firstLine{text, err}
	}()
	var line firstLine
	select {
	case line = <-read:
	case <-time.After(portForwardStartup):
		stop()
		return "", nil, fmt.Errorf("kubectl port-forward reported no address within %s; stderr: %s", portForwardStartup, stderr.String())
	}
	if line.err != nil {
		stop()
		return "", nil, fmt.Errorf("kubectl port-forward stopped before forwarding: %w; stderr: %s", line.err, stderr.String())
	}
	address, err := forwardedAddress(line.text)
	if err != nil {
		stop()
		return "", nil, fmt.Errorf("%w; stderr: %s", err, stderr.String())
	}
	// kubectl logs every forwarded connection; keep reading so it never blocks.
	go func() { _, _ = io.Copy(io.Discard, output) }()
	return address, stop, nil
}

// forward keeps a port-forward to the exporter Service in namespace, and
// starts a new one after a request through it fails, since kubectl exits when
// it cannot reach the Pod.
type forward struct {
	namespace string
	start     func(namespace string) (string, func(), error)
	address   string
	stop      func()
}

// retry makes request through the port-forward, starting one first if there
// is none, and reports whether it succeeded. After a failure the port-forward
// is stopped, so the next call starts a new one.
func (f *forward) retry(what string, request func(address string) error) bool {
	if f.stop == nil {
		address, stop, err := f.start(f.namespace)
		if err != nil {
			fmt.Fprintf(GinkgoWriter, "retrying %s: %v\n", what, err)
			return false
		}
		f.address, f.stop = address, stop
	}
	if err := request(f.address); err != nil {
		fmt.Fprintf(GinkgoWriter, "retrying %s with a new port-forward: %v\n", what, err)
		f.close()
		return false
	}
	return true
}

func (f *forward) close() {
	if f.stop != nil {
		f.stop()
		f.stop = nil
	}
}

// forwardedAddress returns the local address in a kubectl port-forward line
// such as "Forwarding from [::1]:41231 -> 8080".
func forwardedAddress(line string) (string, error) {
	rest, ok := strings.CutPrefix(strings.TrimSpace(line), "Forwarding from ")
	address, _, found := strings.Cut(rest, " -> ")
	if !ok || !found {
		return "", fmt.Errorf("unexpected port-forward output %q", line)
	}
	if _, _, err := net.SplitHostPort(address); err != nil {
		return "", fmt.Errorf("unexpected port-forward address in %q: %w", line, err)
	}
	return address, nil
}

// lockedBuffer collects a command's stderr while the test reads it.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func httpsGet(address, path string, roots *x509.CertPool) (string, error) {
	client := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: roots, ServerName: tlsServerName, MinVersion: tls.VersionTLS12},
	}}
	defer client.CloseIdleConnections()
	resp, err := client.Get("https://" + address + path)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err == nil && resp.StatusCode != http.StatusOK {
		err = fmt.Errorf("%s returned HTTP %d", path, resp.StatusCode)
	}
	return string(body), err
}

func newTestCA() testCA {
	GinkgoHelper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	Expect(err).NotTo(HaveOccurred())
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "exporter e2e CA"},
		NotBefore:             time.Now().Add(-time.Minute),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		KeyUsage:              x509.KeyUsageCertSign,
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	Expect(err).NotTo(HaveOccurred())
	cert, err := x509.ParseCertificate(der)
	Expect(err).NotTo(HaveOccurred())
	return testCA{cert: cert, key: key}
}

func (ca testCA) pool() *x509.CertPool {
	pool := x509.NewCertPool()
	pool.AddCert(ca.cert)
	return pool
}

func (ca testCA) servingPair(dnsName string) ([]byte, []byte) {
	GinkgoHelper()
	return ca.servingPairFrom(dnsName, time.Now().Add(-time.Minute))
}

// servingPairFrom is servingPair for a certificate valid from notBefore.
func (ca testCA) servingPairFrom(dnsName string, notBefore time.Time) ([]byte, []byte) {
	GinkgoHelper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	Expect(err).NotTo(HaveOccurred())
	template := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: dnsName},
		DNSNames:     []string{dnsName},
		NotBefore:    notBefore,
		NotAfter:     notBefore.Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, ca.cert, &key.PublicKey, ca.key)
	Expect(err).NotTo(HaveOccurred())
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	Expect(err).NotTo(HaveOccurred())
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
}
