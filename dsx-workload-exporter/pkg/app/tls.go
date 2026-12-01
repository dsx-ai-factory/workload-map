// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package app

import (
	"crypto/tls"
	"fmt"

	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/tlskeypair"
)

// ServerTLSConfig serves the key pair in certFile and keyFile. Each full TLS
// handshake checks the files again, so a renewed certificate is served without
// a restart. A client that resumes a session keeps the certificate it verified.
func ServerTLSConfig(certFile, keyFile string) (*tls.Config, error) {
	pair, err := tlskeypair.New(certFile, keyFile)
	if err != nil {
		return nil, fmt.Errorf("load metrics TLS certificate: %w", err)
	}
	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
			return pair.Certificate(), nil
		},
	}, nil
}
