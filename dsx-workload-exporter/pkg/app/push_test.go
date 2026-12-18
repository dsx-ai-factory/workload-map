// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package app

import (
	"context"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel/attribute"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	"k8s.io/apimachinery/pkg/runtime/schema"

	collector "github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/adapters/otel"
	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/store"
)

// recordingExporter keeps the metric names of each batch it is asked to export.
type recordingExporter struct {
	mu      sync.Mutex
	batches [][]string
}

func TestPushExportsTheGaugesWhenStoppedBeforeTheFirstInterval(t *testing.T) {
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
	exporter := &recordingExporter{}
	runtime := &httpTestRuntime{started: make(chan struct{}), stopped: make(chan struct{})}
	application, err := New(Components{Runtime: runtime, Store: publications, Definitions: definitionRunner{},
		Push: sdkmetric.NewPeriodicReader(exporter, sdkmetric.WithInterval(time.Hour))})
	require.NoError(t, err)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- application.ServeListener(ctx, lifecycleListener(t)) }()
	select {
	case <-runtime.started:
	case <-time.After(5 * time.Second):
		t.Fatal("runtime did not start")
	}

	cancel()
	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("application did not shut down")
	}
	exporter.mu.Lock()
	defer exporter.mu.Unlock()
	require.Len(t, exporter.batches, 1, "only the shutdown export runs before the first interval")
	require.Subset(t, exporter.batches[0], []string{
		collector.MetricPodWorkloadInfo, collector.MetricWorkloadStatus,
		collector.MetricWorkloadCreatedTimestamp, collector.MetricExporterObservationValid,
	}, "the final export must include every gauge family")
}

func (e *recordingExporter) Temporality(kind sdkmetric.InstrumentKind) metricdata.Temporality {
	return sdkmetric.DefaultTemporalitySelector(kind)
}

func (e *recordingExporter) Aggregation(kind sdkmetric.InstrumentKind) sdkmetric.Aggregation {
	return sdkmetric.DefaultAggregationSelector(kind)
}

func (e *recordingExporter) Export(_ context.Context, data *metricdata.ResourceMetrics) error {
	var names []string
	for _, scope := range data.ScopeMetrics {
		for _, m := range scope.Metrics {
			names = append(names, m.Name)
		}
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	e.batches = append(e.batches, names)
	return nil
}

func (e *recordingExporter) ForceFlush(context.Context) error { return nil }

func (e *recordingExporter) Shutdown(context.Context) error { return nil }

func TestPushServesOnlyHealthProbes(t *testing.T) {
	t.Setenv("OTEL_RESOURCE_ATTRIBUTES", "k8s.pod.name=exporter-0")
	push := sdkmetric.NewManualReader()
	runtime := &httpTestRuntime{started: make(chan struct{}), stopped: make(chan struct{})}
	runtime.ready.Store(true)
	application, err := New(Components{Runtime: runtime, Store: store.New(), Definitions: definitionRunner{}, Push: push})
	require.NoError(t, err)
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

	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	for path, want := range map[string]int{"/metrics": http.StatusNotFound, "/healthz": http.StatusOK, "/readyz": http.StatusOK} {
		resp, err := client.Get("http://" + listener.Addr().String() + path)
		require.NoError(t, err)
		require.NoError(t, resp.Body.Close())
		require.Equal(t, want, resp.StatusCode, path)
	}

	var data metricdata.ResourceMetrics
	require.NoError(t, push.Collect(t.Context(), &data))
	for key, want := range map[attribute.Key]string{"service.name": "dsx-workload-exporter", "k8s.pod.name": "exporter-0"} {
		value, ok := data.Resource.Set().Value(key)
		require.True(t, ok, key)
		require.Equal(t, want, value.AsString())
	}
}
