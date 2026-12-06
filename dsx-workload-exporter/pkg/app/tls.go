// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package app

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"

	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/tlskeypair"
)

// ServerTLSConfig serves the key pair in certFile and keyFile. Each full TLS
// handshake checks the files again, so a renewed certificate is served without
// a restart. A client that resumes a session keeps the certificate it verified.
// valid reports whether the chain served now is valid; see Application.TLSValid.
func ServerTLSConfig(certFile, keyFile string) (config *tls.Config, valid func() error, err error) {
	pair, err := tlskeypair.New(certFile, keyFile, x509.ExtKeyUsageServerAuth)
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
