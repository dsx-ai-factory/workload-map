// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package runner

import (
	"bytes"
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/pprof/profile"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/wait"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/utils/ptr"

	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/config"
)

func TestLiveHeap(t *testing.T) {
	prof := &profile.Profile{
		SampleType: []*profile.ValueType{
			{Type: "alloc_objects", Unit: "count"}, {Type: "alloc_space", Unit: "bytes"},
			{Type: "inuse_objects", Unit: "count"}, {Type: "inuse_space", Unit: "bytes"},
		},
		Sample: []*profile.Sample{
			{Value: []int64{1, 100, 1, 40}},
			{Value: []int64{2, 200, 1, 60}},
		},
	}
	var buf bytes.Buffer
	if err := prof.Write(&buf); err != nil {
		t.Fatal(err)
	}
	got, err := liveHeap(buf.Bytes())
	if err != nil || got != 100 {
		t.Fatalf("liveHeap = %d, %v, want 100", got, err)
	}
	if _, err := liveHeap([]byte("not a profile")); err == nil {
		t.Fatal("liveHeap accepted garbage")
	}
}

func TestIsRolledOut(t *testing.T) {
	tests := map[string]struct {
		d    appsv1.Deployment
		want bool
	}{
		"done": {appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Generation: 3},
			Spec:       appsv1.DeploymentSpec{Replicas: ptr.To[int32](1)},
			Status:     appsv1.DeploymentStatus{ObservedGeneration: 3, Replicas: 1, UpdatedReplicas: 1, AvailableReplicas: 1},
		}, true},
		"old generation": {appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Generation: 4},
			Status:     appsv1.DeploymentStatus{ObservedGeneration: 3, Replicas: 1, UpdatedReplicas: 1, AvailableReplicas: 1},
		}, false},
		"old Pod still there": {appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Generation: 3},
			Status:     appsv1.DeploymentStatus{ObservedGeneration: 3, Replicas: 2, UpdatedReplicas: 1, AvailableReplicas: 1},
		}, false},
		"new Pod not available": {appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Generation: 3},
			Status:     appsv1.DeploymentStatus{ObservedGeneration: 3, Replicas: 1, UpdatedReplicas: 1},
		}, false},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			if got := isRolledOut(&tc.d); got != tc.want {
				t.Fatalf("isRolledOut = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestNewestPod(t *testing.T) {
	now := time.Now()
	pod := func(name string, age time.Duration, deleting bool) *corev1.Pod {
		p := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{
			Name: name, Namespace: "karta-system",
			Labels:            map[string]string{"app.kubernetes.io/name": "dsx-workload-exporter"},
			CreationTimestamp: metav1.NewTime(now.Add(-age)),
		}, Status: corev1.PodStatus{Phase: corev1.PodRunning}}
		if deleting {
			p.DeletionTimestamp = ptr.To(metav1.NewTime(now))
			p.Finalizers = []string{"test"}
		}
		return p
	}
	exporter := config.Exporter{Namespace: "karta-system", Name: "dsx-workload-exporter"}

	pending := pod("newest-pending", 0, false)
	pending.Status.Phase = corev1.PodPending
	kube := fake.NewClientset(pod("old", time.Hour, false), pod("new", time.Minute, false),
		pod("newest-deleting", time.Second, true), pending)
	got, err := newestPod(context.Background(), kube, exporter)
	if err != nil || got != "new" {
		t.Fatalf("newestPod = %q, %v, want new", got, err)
	}

	_, err = newestPod(context.Background(), fake.NewClientset(), exporter)
	if !errors.Is(err, ErrNoExporterPod) {
		t.Fatalf("newestPod without Pods = %v, want ErrNoExporterPod", err)
	}
}

func TestRetryAPI(t *testing.T) {
	gr := schema.GroupResource{Resource: "pods"}
	tests := map[string]struct {
		err       error
		wantCalls int
	}{
		"success":         {nil, 1},
		"not found":       {apierrors.NewNotFound(gr, "x"), 1},
		"conflict":        {apierrors.NewConflict(gr, "x", errors.New("c")), 1},
		"too many":        {apierrors.NewTooManyRequests("slow down", 0), 5},
		"server timeout":  {apierrors.NewServerTimeout(gr, "list", 0), 5},
		"transport error": {errors.New("net/http: TLS handshake timeout"), 5},
	}
	apiBackoff = wait.Backoff{Duration: time.Millisecond, Steps: 5}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			calls := 0
			_ = retryAPI(context.Background(), func(context.Context) error { calls++; return tc.err })
			if calls != tc.wantCalls {
				t.Fatalf("calls = %d, want %d", calls, tc.wantCalls)
			}
		})
	}
}

func TestRetryAPIStopsOnCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	calls := 0
	_ = retryAPI(ctx, func(context.Context) error { calls++; return errors.New("TLS handshake timeout") })
	if calls != 1 {
		t.Fatalf("calls = %d after cancel, want 1", calls)
	}
}
