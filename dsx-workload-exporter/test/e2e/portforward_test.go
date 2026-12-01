//go:build e2e

// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package e2e

import "testing"

func TestForwardedAddress(t *testing.T) {
	for line, want := range map[string]string{
		"Forwarding from 127.0.0.1:41231 -> 8080\n": "127.0.0.1:41231",
		"Forwarding from [::1]:41231 -> 8080\n":     "[::1]:41231",
	} {
		got, err := forwardedAddress(line)
		if err != nil || got != want {
			t.Errorf("forwardedAddress(%q) = %q, %v; want %q", line, got, err, want)
		}
	}
	for _, line := range []string{
		"error: unable to forward port\n",
		"Forwarding from 127.0.0.1 -> 8080\n",
		"Handling connection for 41231\n",
	} {
		if got, err := forwardedAddress(line); err == nil {
			t.Errorf("forwardedAddress(%q) = %q, want an error", line, got)
		}
	}
}
