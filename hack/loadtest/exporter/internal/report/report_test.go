// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package report

import (
	"context"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/common/model"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/config"
)

// fakeQuerier answers a query by the first substring that matches it.
type fakeQuerier struct {
	answers map[string]float64
	queries []string
	times   []time.Time
}

func (f *fakeQuerier) Query(_ context.Context, query string, at time.Time) (model.Vector, error) {
	f.queries = append(f.queries, query)
	f.times = append(f.times, at)
	for match, v := range f.answers {
		if strings.Contains(query, match) {
			return model.Vector{{Value: model.SampleValue(v)}}, nil
		}
	}
	return nil, nil
}

func testRecord(t0 time.Time) *Record {
	cfg := config.Config{
		Tier:            "10k",
		Scale:           config.Scale{Pods: 10000, Nodes: 50, Namespaces: 20, PodsPerNode: 200},
		Mix:             config.Mix{Deployment: 35, Job: 15, JobSet: 35, LeaderWorkerSet: 10, Pod: 5},
		PodsPerWorkload: 4,
		Exporter:        config.Exporter{Namespace: "karta-system", Name: "dsx-workload-exporter"},
		Budgets: config.Budgets{
			Sync:                 metav1.Duration{Duration: 2 * time.Minute},
			Memory:               resource.MustParse("512Mi"),
			Scrape:               metav1.Duration{Duration: 5 * time.Second},
			APIRequestsPerSecond: 20,
			Drain:                metav1.Duration{Duration: time.Minute},
			Recover:              metav1.Duration{Duration: 2 * time.Minute},
		},
	}
	rec := NewRecord(cfg)
	at := func(s int) time.Time { return t0.Add(time.Duration(s) * time.Second) }
	rec.Phases = map[string]time.Time{
		PhaseCreate: at(0), PhaseSync: at(60), PhaseSteady: at(300), PhaseChurn: at(900),
		PhaseDrain: at(1800), PhaseRecover: at(1830), PhaseReport: at(1950),
	}
	rec.Marks = map[string]time.Time{
		MarkPodsCreated: at(120), MarkRowsSynced: at(210), MarkDrained: at(1820), MarkRecovered: at(1920),
	}
	rec.ChurnCycles = 15
	rec.LiveHeap["steady"] = 123456
	return rec
}

func TestBuildPass(t *testing.T) {
	t0 := time.Unix(1_700_000_000, 0)
	q := &fakeQuerier{answers: map[string]float64{
		"container_memory_working_set_bytes": 400 * 1024 * 1024,
		"scrape_duration_seconds":            1.5,
		"rest_client_requests_total":         3,
	}}
	rep, err := Build(context.Background(), testRecord(t0), q, t0.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if !rep.Pass {
		t.Fatalf("report failed:\n%s", rep.Text())
	}
	// Every budget exactly once, with its value.
	want := map[string]float64{
		"rows after Pods": 90, "memory max": 400 * 1024 * 1024, "scrape max": 1.5,
		"API requests": 3, "queues empty": 20, "rows after restart": 90,
	}
	got := map[string]float64{}
	for _, row := range rep.Budgets {
		if _, dup := got[row.Budget]; dup || row.Value == nil {
			t.Fatalf("budget %q repeated or without a value", row.Budget)
		}
		got[row.Budget] = *row.Value
	}
	if !maps.Equal(got, want) {
		t.Errorf("budgets = %v, want %v", got, want)
	}
	// The steady window is 600s and ends where churn starts.
	steadyEnd := t0.Add(900 * time.Second)
	for i, query := range q.queries {
		if strings.Contains(query, "scrape_duration_seconds") && (!strings.Contains(query, "[600s:15s]") || !q.times[i].Equal(steadyEnd)) {
			t.Errorf("scrape query %q at %v, want the 600s window at %v", query, q.times[i], steadyEnd)
		}
	}
	if !strings.Contains(rep.Text(), "exporter live heap, steady") {
		t.Error("live heap missing from the context lines")
	}
}

func TestBuildFailsOverBudgetAndMissingValues(t *testing.T) {
	t0 := time.Unix(1_700_000_000, 0)
	rec := testRecord(t0)
	delete(rec.Marks, MarkRecovered) // the recover wait never finished
	q := &fakeQuerier{answers: map[string]float64{
		"container_memory_working_set_bytes": 600 * 1024 * 1024,
		"scrape_duration_seconds":            1,
		"rest_client_requests_total":         3,
	}}
	rep, err := Build(context.Background(), rec, q, t0.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	failed := map[string]bool{}
	for _, row := range rep.Budgets {
		if !row.Pass {
			failed[row.Budget] = true
		}
	}
	if rep.Pass || !failed["memory max"] || !failed["rows after restart"] || len(failed) != 2 {
		t.Fatalf("failed budgets = %v, want memory max and rows after restart", failed)
	}
	dir := t.TempDir()
	if err := rep.Write(dir); !errors.Is(err, ErrBudget) {
		t.Fatalf("Write = %v, want ErrBudget", err)
	}
	for _, name := range []string{ReportFile, SummaryFile} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Errorf("%s not written: %v", name, err)
		}
	}
}

func TestBuildChurnOnlyRun(t *testing.T) {
	t0 := time.Unix(1_700_000_000, 0)
	rec := testRecord(t0)
	for _, p := range []string{PhaseCreate, PhaseSync, PhaseSteady} {
		delete(rec.Phases, p)
	}
	rep, err := Build(context.Background(), rec, &fakeQuerier{}, t0.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	var phases []string
	for _, row := range rep.Budgets {
		if !row.Pass {
			t.Errorf("%s %s failed", row.Phase, row.Budget)
		}
		phases = append(phases, row.Phase)
	}
	if !slices.Equal(phases, []string{PhaseDrain, PhaseRecover}) {
		t.Errorf("churn-only run reported %v, want drain and recover", phases)
	}
}

func TestBuildSteadyWindowEndsBeforeProfiles(t *testing.T) {
	t0 := time.Unix(1_700_000_000, 0)
	rec := testRecord(t0)
	rec.Marks[MarkSteadyEnd] = t0.Add(890 * time.Second) // profiles ran from 890s to churn at 900s
	q := &fakeQuerier{}
	if _, err := Build(context.Background(), rec, q, t0.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	for i, query := range q.queries {
		if strings.Contains(query, "scrape_duration_seconds") && (!strings.Contains(query, "[590s:15s]") || !q.times[i].Equal(rec.Marks[MarkSteadyEnd])) {
			t.Errorf("scrape query %q at %v, want the 590s window ending at the steady end mark", query, q.times[i])
		}
	}
}

// A measurement Prometheus has no data for fails its budget: missing data is not 0.
func TestBuildFailsWithoutMeasurements(t *testing.T) {
	t0 := time.Unix(1_700_000_000, 0)
	rep, err := Build(context.Background(), testRecord(t0), &fakeQuerier{}, t0.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range rep.Budgets {
		if row.Phase == PhaseSteady && (row.Pass || row.Value != nil) {
			t.Errorf("%s without data: pass=%v value=%v", row.Budget, row.Pass, row.Value)
		}
	}
	if rep.Pass {
		t.Error("report passed without steady measurements")
	}
}

func TestBuildNeedsSteadyOrChurn(t *testing.T) {
	rec := NewRecord(config.Config{})
	if _, err := Build(context.Background(), rec, &fakeQuerier{}, time.Now()); err == nil {
		t.Fatal("Build accepted a record without steady or churn")
	}
}

func TestRecordRoundTrip(t *testing.T) {
	t0 := time.Unix(1_700_000_000, 0).UTC()
	rec := testRecord(t0)
	dir := t.TempDir()
	if err := rec.Save(dir); err != nil {
		t.Fatal(err)
	}
	got, err := LoadRecord(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Phases[PhaseChurn].Equal(rec.Phases[PhaseChurn]) || got.Config.Budgets.Memory.Cmp(rec.Config.Budgets.Memory) != 0 {
		t.Fatalf("record changed in a round trip: %+v", got)
	}
}
