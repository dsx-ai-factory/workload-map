// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package app

import (
	"context"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/runtime/schema"

	collector "github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/adapters/otel"
	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/store"
)

// testElector leads when told to, and hands over when the test releases it.
type testElector struct {
	leading  atomic.Bool
	ready    chan func() bool
	stopping chan struct{}
	release  chan struct{}
	returned atomic.Bool
}

func newTestElector() *testElector {
	return &testElector{ready: make(chan func() bool, 1), stopping: make(chan struct{}), release: make(chan struct{})}
}

func (e *testElector) Run(ctx context.Context, ready func() bool) {
	e.ready <- ready
	<-ctx.Done()
	close(e.stopping)
	<-e.release
	e.returned.Store(true)
}

func (e *testElector) IsLeading() bool { return e.leading.Load() }

func electionStore() store.PublicationStore {
	publications := store.New()
	root := store.ObjectRef{UID: "root", Namespace: "ns", Name: "training", GVK: schema.GroupVersionKind{Group: "batch", Version: "v1", Kind: "Job"}}
	source := store.SourceKey{Resource: schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "jobs"}, Namespace: "ns"}
	publications.SetSourceHealth(source, store.SourceHealth{GVK: root.GVK, Synced: true})
	publications.UpsertWorkload(&store.WorkloadResult{
		Record:   store.WorkloadRecord{UID: root.UID, Ref: root, OwnerResolution: store.Resolved, HasStatus: true, Phases: []string{"Running"}, CreatedTimestamp: 50},
		HasValue: true, Sources: []store.SourceKey{source}, CreationSources: []store.SourceKey{source},
	})
	publications.UpsertPod(&store.PodResult{
		Record:   store.PodRecord{UID: "pod", Namespace: "ns", Name: "worker", Workload: root, OwnerResolution: store.Resolved},
		HasValue: true, Sources: []store.SourceKey{source},
	})
	return publications
}

func familyNames(t *testing.T, h *httpApplication) []string {
	t.Helper()
	families := h.scrape(t)
	names := make([]string, 0, len(families))
	for name := range families {
		names = append(names, name)
	}
	return names
}

func leaderValue(t *testing.T, h *httpApplication) float64 {
	t.Helper()
	family := h.scrape(t)[collector.MetricExporterLeader]
	require.NotNil(t, family)
	require.Len(t, family.Metric, 1)
	return family.Metric[0].GetGauge().GetValue()
}

func TestHTTPStandbyStaysReadyAndServesOnlyItsOwnDiagnostics(t *testing.T) {
	elector := newTestElector()
	h := startHTTPComponents(t, Components{Store: electionStore(), Elector: elector}, nil)
	// Cleanups run last first: hand over before the application stops.
	t.Cleanup(func() { close(elector.release) })

	var ready func() bool
	select {
	case ready = <-elector.ready:
	case <-time.After(5 * time.Second):
		t.Fatal("the elector did not start")
	}
	// The elector campaigns once the runtime has published what its watches
	// delivered, not as soon as they are ready.
	h.runtime.ready.Store(true)
	require.False(t, ready())
	h.runtime.caughtUp.Store(true)
	require.True(t, ready())

	// Readiness does not depend on the Lease, so rolling updates can finish.
	h.status(t, "/readyz", http.StatusOK)
	standby := []string{collector.MetricExporterObservationValid, collector.MetricExporterLeader}
	require.ElementsMatch(t, standby, familyNames(t, h))
	require.Zero(t, leaderValue(t, h))

	elector.leading.Store(true)
	require.ElementsMatch(t, append([]string{collector.MetricPodWorkloadInfo, collector.MetricWorkloadStatus, collector.MetricWorkloadCreatedTimestamp}, standby...), familyNames(t, h))
	require.Equal(t, 1.0, leaderValue(t, h))

	elector.leading.Store(false)
	require.ElementsMatch(t, standby, familyNames(t, h))
	h.status(t, "/readyz", http.StatusOK)
}

func TestHTTPApplicationReturnsOnlyAfterTheElectorHandsOver(t *testing.T) {
	elector := newTestElector()
	h := startHTTPComponents(t, Components{Store: electionStore(), Elector: elector}, nil)
	select {
	case <-elector.ready:
	case <-time.After(5 * time.Second):
		close(elector.release)
		t.Fatal("the elector did not start")
	}
	h.cancel()
	select {
	case <-elector.stopping:
	case <-time.After(5 * time.Second):
		t.Fatal("the elector did not see the shutdown")
	}
	select {
	case <-h.done:
		t.Fatal("the application returned before the elector handed over")
	case <-time.After(50 * time.Millisecond):
	}
	close(elector.release)
	h.stop(t)
	require.True(t, elector.returned.Load())
}
