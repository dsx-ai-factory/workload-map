// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package report

import (
	"context"
	"errors"
	"os"
	"path/filepath"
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
}

func (f *fakeQuerier) Query(_ context.Context, query string, _ time.Time) (model.Vector, error) {
	f.queries = append(f.queries, query)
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
	want := map[string]float64{"rows after Pods": 90, "queues empty": 20, "rows after restart": 90, "scrape max": 1.5}
	for _, row := range rep.Budgets {
		if w, ok := want[row.Budget]; ok && (row.Value == nil || *row.Value != w) {
			t.Errorf("%s = %v, want %v", row.Budget, row.Value, w)
		}
	}
	if len(rep.Budgets) != 6 {
		t.Errorf("got %d budgets, want 6", len(rep.Budgets))
	}
	// The steady window ends where churn starts: 600s.
	if !anyContains(q.queries, "[600s:15s]") {
		t.Errorf("no query over the 600s steady window in %v", q.queries)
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
	for _, row := range rep.Budgets {
		if row.Phase == PhaseSync || row.Phase == PhaseSteady {
			t.Errorf("churn-only run reported %s %s", row.Phase, row.Budget)
		}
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

func anyContains(list []string, sub string) bool {
	for _, s := range list {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}
