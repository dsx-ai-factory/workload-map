// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package app

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"strings"

	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/tlskeypair"
)

// Scrape says how Prometheus verifies the serving certificate, as far as it is
// known: the CA certificates it trusts and the name it verifies. Without a
// name, Prometheus verifies the address it scrapes, such as the Pod's IP
// addresses in IPAddresses.
type Scrape struct {
	CAFile      string
	ServerName  string
	IPAddresses []net.IP
}

// ParsePodIPs parses the comma-separated IP addresses that the downward API
// gives for status.podIPs.
func ParsePodIPs(list string) ([]net.IP, error) {
	if strings.TrimSpace(list) == "" {
		return nil, errors.New("no Pod IP addresses")
	}
	var ips []net.IP
	for _, field := range strings.Split(list, ",") {
		ip := net.ParseIP(strings.TrimSpace(field))
		if ip == nil {
			return nil, fmt.Errorf("%q is not an IP address", field)
		}
		ips = append(ips, ip)
	}
	return ips, nil
}

// ServerTLSConfig serves the key pair in certFile and keyFile. Each full TLS
// handshake checks the files again, so a renewed certificate is served without
// a restart. A client that resumes a session keeps the certificate it verified.
// A renewed certificate is served once Prometheus can verify it, judged with
// scrape. valid reports whether Prometheus can verify the certificate served
// now; see Application.TLSValid.
func ServerTLSConfig(certFile, keyFile string, scrape Scrape) (config *tls.Config, valid func() error, err error) {
	pair, err := tlskeypair.New(certFile, keyFile, tlskeypair.Peer{
		Usage:       x509.ExtKeyUsageServerAuth,
		RootsFile:   scrape.CAFile,
		ServerName:  scrape.ServerName,
		IPAddresses: scrape.IPAddresses,
	})
	if err != nil {
		return nil, nil, fmt.Errorf("load metrics TLS certificate: %w", err)
	}
	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
			return pair.Certificate(), nil
		},
	}, pair.Valid, nil
}
