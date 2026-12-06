// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package runner

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/config"
)

func testProfiler(t *testing.T, host string) *Profiler {
	t.Helper()
	exporter := config.Exporter{Namespace: "karta-system", Name: "dsx-workload-exporter", Pprof: config.Pprof{Enabled: true, Port: 6060}}
	kube := fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "exporter-1", Namespace: exporter.Namespace,
			Labels: map[string]string{"app.kubernetes.io/name": exporter.Name}, CreationTimestamp: metav1.Now()},
		Status: corev1.PodStatus{Phase: corev1.PodRunning},
	})
	return &Profiler{rest: &rest.Config{Host: host}, kube: kube, exporter: exporter, dir: t.TempDir(), log: slog.Default()}
}

// A server that accepts the port-forward request and never answers must not
// block forward past its setup timeout.
func TestForwardTimesOutOnStalledUpgrade(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-release }))
	defer srv.Close()
	defer close(release)
	forwardSetupTimeout = 300 * time.Millisecond
	defer func() { forwardSetupTimeout = time.Minute }()

	start := time.Now()
	_, _, err := testProfiler(t, srv.URL).forward(context.Background())
	if !errors.Is(err, errForwardTimeout) {
		t.Fatalf("forward = %v, want a timeout", err)
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("forward took %s on a stalled upgrade", elapsed)
	}
}

// An early failure is reported as itself, not as a timeout.
func TestForwardReportsEarlyFailure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "pods/portforward is forbidden", http.StatusForbidden)
	}))
	defer srv.Close()

	_, _, err := testProfiler(t, srv.URL).forward(context.Background())
	if err == nil || errors.Is(err, errForwardTimeout) {
		t.Fatalf("forward = %v, want the server's refusal", err)
	}
	if !strings.Contains(err.Error(), "exporter-1") {
		t.Errorf("error %q does not name the Pod", err)
	}
}
