//go:build e2e

// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package e2e

import (
	"errors"
	"fmt"
	"testing"

	"github.com/stretchr/testify/require"
)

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

func TestForwardStartsANewPortForwardAfterAFailedRequest(t *testing.T) {
	started, stopped := 0, 0
	f := &forward{namespace: "ns", start: func(namespace string) (string, func(), error) {
		started++
		if started == 1 {
			return "", nil, errors.New("kubectl port-forward stopped before forwarding")
		}
		return fmt.Sprintf("127.0.0.1:%d", started), func() { stopped++ }, nil
	}}
	var used []string
	failFirst := true
	request := func(address string) error {
		used = append(used, address)
		if failFirst {
			failFirst = false
			return errors.New("connection refused")
		}
		return nil
	}

	require.False(t, f.retry("/healthz", request), "the port-forward did not start")
	require.False(t, f.retry("/healthz", request), "the request through it failed")
	require.Equal(t, 1, stopped, "the port-forward that failed a request is stopped")
	require.True(t, f.retry("/healthz", request), "a new port-forward is started")
	require.True(t, f.retry("/readyz", request), "and kept while requests succeed")
	require.Equal(t, []string{"127.0.0.1:2", "127.0.0.1:3", "127.0.0.1:3"}, used)
	f.close()
	require.Equal(t, 2, stopped)
}
