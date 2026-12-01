// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package report turns the phase times of one run and the Prometheus data of its
// window into the budget table, report.txt and summary.json.
package report

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/prometheus/common/model"

	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/config"
)

// Record is what the runner measured: phase starts and the points inside them.
// The runner rewrites it after every phase, so an interrupted run still reports.
type Record struct {
	Config      config.Config        `json:"config"`
	Plan        config.Plan          `json:"plan"`
	Phases      map[string]time.Time `json:"phases"`
	Marks       map[string]time.Time `json:"marks"`
	ChurnCycles int                  `json:"churnCycles"`
	// LiveHeap is the in-use heap of the profile taken after a forced GC, per label.
	LiveHeap map[string]int64 `json:"liveHeap,omitempty"`
}

// Report is the budget table and the context lines of one run.
type Report struct {
	Tier        string `json:"tier"`
	Pass        bool   `json:"pass"`
	Budgets     []Row  `json:"budgets"`
	Context     []Line `json:"context"`
	Workloads   int    `json:"workloads"`
	Pods        int    `json:"pods"`
	ChurnCycles int    `json:"churnCycles"`
	RunDir      string `json:"-"`
}

// Row is one budget. A nil Value means the run did not measure it, which fails.
type Row struct {
	Phase  string   `json:"phase"`
	Budget string   `json:"budget"`
	Unit   string   `json:"unit"`
	Value  *float64 `json:"value"`
	Limit  float64  `json:"limit"`
	Pass   bool     `json:"pass"`
}

// Line is a value reported without a budget.
type Line struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// Querier runs one instant PromQL query at a time.
type Querier interface {
	Query(ctx context.Context, query string, at time.Time) (model.Vector, error)
}

// Phase and mark names shared with the runner.
const (
	PhaseCreate  = "create"
	PhaseSync    = "sync"
	PhaseSteady  = "steady"
	PhaseChurn   = "churn"
	PhaseDrain   = "drain"
	PhaseRecover = "recover"
	PhaseReport  = "report"

	MarkPodsCreated   = "podsCreated"
	MarkSteadyEnd     = "steadyEnd"
	MarkRowsSynced    = "rowsSynced"
	MarkDrained       = "drained"
	MarkExporterReady = "exporterReady"
	MarkRecovered     = "recovered"

	RecordFile  = "phases.json"
	ReportFile  = "report.txt"
	SummaryFile = "summary.json"
)

// ErrBudget is returned by Write when at least one budget failed.
var ErrBudget = errors.New("budget failed")

// NewRecord starts an empty record for a run.
func NewRecord(cfg config.Config) *Record {
	return &Record{
		Config:   cfg,
		Plan:     cfg.Plan(),
		Phases:   map[string]time.Time{},
		Marks:    map[string]time.Time{},
		LiveHeap: map[string]int64{},
	}
}

// LoadRecord reads the record of a run directory.
func LoadRecord(dir string) (*Record, error) {
	data, err := os.ReadFile(filepath.Join(dir, RecordFile))
	if err != nil {
		return nil, fmt.Errorf("read run record: %w", err)
	}
	rec := &Record{}
	if err := json.Unmarshal(data, rec); err != nil {
		return nil, fmt.Errorf("parse %s: %w", RecordFile, err)
	}
	return rec, nil
}

// Save writes the record to a run directory.
func (r *Record) Save(dir string) error {
	data, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return fmt.Errorf("encode run record: %w", err)
	}
	return os.WriteFile(filepath.Join(dir, RecordFile), data, 0o644)
}

// Build queries Prometheus for every budget and context line of a run. A query
// that fails leaves its value empty rather than ending the report.
func Build(ctx context.Context, rec *Record, q Querier, now time.Time) (*Report, error) {
	cfg := rec.Config
	phase := func(name string) (time.Time, bool) { t, ok := rec.Phases[name]; return t, ok }
	first := func(names ...string) time.Time {
		for _, name := range names {
			if t, ok := phase(name); ok {
				return t
			}
		}
		return now
	}

	// A run that started at churn has no steady phase; its window covers churn instead.
	_, hasSteady := phase(PhaseSteady)
	windowStart, ok := phase(PhaseSteady)
	if !ok {
		if windowStart, ok = phase(PhaseChurn); !ok {
			return nil, fmt.Errorf("no steady or churn phase in %s", RecordFile)
		}
	}
	windowEnd := first(PhaseDrain, PhaseRecover, PhaseReport)
	if hasSteady {
		windowEnd = first(PhaseChurn, PhaseRecover, PhaseReport)
		// The profiles after steady force a GC; the window ends before them.
		if t, ok := rec.Marks[MarkSteadyEnd]; ok {
			windowEnd = t
		}
	}
	window := seconds(windowEnd.Sub(windowStart))
	runEnd := first(PhaseReport)
	runStart := first(PhaseCreate)
	if runStart.Equal(now) {
		runStart = windowStart
	}
	run := seconds(runEnd.Sub(runStart))

	job := fmt.Sprintf(`job=%q`, cfg.Exporter.Name)
	container := fmt.Sprintf(`namespace=%q,container=%q`, cfg.Exporter.Namespace, cfg.Exporter.Name)
	value := func(query string, at time.Time) *float64 {
		vec, err := q.Query(ctx, query, at)
		if err != nil || len(vec) == 0 || math.IsNaN(float64(vec[0].Value)) {
			return nil
		}
		v := float64(vec[0].Value)
		return &v
	}
	// between is the seconds from one phase start or mark to another.
	between := func(from, to string) *float64 {
		point := func(name string) (time.Time, bool) {
			if t, ok := rec.Phases[name]; ok {
				return t, true
			}
			t, ok := rec.Marks[name]
			return t, ok
		}
		start, ok1 := point(from)
		end, ok2 := point(to)
		if !ok1 || !ok2 {
			return nil
		}
		v := end.Sub(start).Seconds()
		return &v
	}

	rep := &Report{
		Tier:        cfg.Tier,
		Workloads:   rec.Plan.Workloads,
		Pods:        rec.Plan.ExpectedPods,
		ChurnCycles: rec.ChurnCycles,
	}
	check := func(phase, budget, unit string, v *float64, limit float64) {
		rep.Budgets = append(rep.Budgets, Row{
			Phase: phase, Budget: budget, Unit: unit, Value: v, Limit: limit, Pass: v != nil && *v <= limit,
		})
	}
	if _, ok := phase(PhaseSync); ok {
		check(PhaseSync, "rows after Pods", "s", between(MarkPodsCreated, MarkRowsSynced), cfg.Budgets.Sync.Seconds())
	}
	if hasSteady {
		check(PhaseSteady, "memory max", "bytes", value(fmt.Sprintf(
			"max_over_time(max(container_memory_working_set_bytes{%s})[%ds:15s])", container, window), windowEnd),
			float64(cfg.Budgets.Memory.Value()))
		check(PhaseSteady, "scrape max", "s", value(fmt.Sprintf(
			"max_over_time(max(scrape_duration_seconds{%s})[%ds:15s])", job, window), windowEnd),
			cfg.Budgets.Scrape.Seconds())
		check(PhaseSteady, "API requests", "req/s", value(fmt.Sprintf(
			"sum(rate(rest_client_requests_total{%s}[%ds]))", job, window), windowEnd),
			cfg.Budgets.APIRequestsPerSecond)
	}
	if _, ok := phase(PhaseDrain); ok {
		check(PhaseDrain, "queues empty", "s", between(PhaseDrain, MarkDrained), cfg.Budgets.Drain.Seconds())
	}
	if _, ok := phase(PhaseRecover); ok {
		check(PhaseRecover, "rows after restart", "s", between(PhaseRecover, MarkRecovered), cfg.Budgets.Recover.Seconds())
	}
	rep.Pass = !slices.ContainsFunc(rep.Budgets, func(r Row) bool { return !r.Pass })

	info := func(name string, v *float64) {
		rep.Context = append(rep.Context, Line{Name: name, Value: format(v)})
	}
	// queueP99 is the p99 per exporter queue. The histogram buckets are powers of
	// ten, so each value is an interpolated estimate within its decade.
	queueP99 := func(name, histogram string, window int, at time.Time) {
		vec, err := q.Query(ctx, fmt.Sprintf(
			`histogram_quantile(0.99, sum by (le, name) (increase(%s{%s,name=~"exporter-(pods|workloads)"}[%ds])))`,
			histogram, job, window), at)
		var parts []string
		if err == nil {
			for _, s := range vec {
				queue := strings.TrimPrefix(string(s.Metric["name"]), "exporter-")
				v := "idle"
				if !math.IsNaN(float64(s.Value)) {
					v = strconv.FormatFloat(math.Round(float64(s.Value)*1000)/1000, 'f', -1, 64)
				}
				parts = append(parts, queue+"="+v)
			}
		}
		slices.Sort(parts)
		rep.Context = append(rep.Context, Line{Name: name, Value: strings.Join(parts, " ")})
	}

	info("create s", between(PhaseCreate, PhaseSync))
	info("create -> all Pods s", between(PhaseSync, MarkPodsCreated))
	info("exporter memory max, whole run", value(fmt.Sprintf(
		"max_over_time(max(container_memory_working_set_bytes{%s})[%ds:15s])", container, run), runEnd))
	// The live heap after a forced GC: comparable across runs, unlike heap in use,
	// which also holds garbage the GC has not collected yet.
	for _, label := range []string{"steady", "drained", "recovered"} {
		if v, ok := rec.LiveHeap[label]; ok {
			f := float64(v)
			info("exporter live heap, "+label, &f)
		}
	}
	info("exporter Go heap in use, steady", value(fmt.Sprintf(
		"max_over_time(max(go_memstats_heap_inuse_bytes{%s})[%ds:15s])", job, window), windowEnd))
	info("exporter CPU cores, steady mean", value(fmt.Sprintf(
		"sum(rate(container_cpu_usage_seconds_total{%s}[%ds]))", container, window), windowEnd))
	info("scrape samples, steady", value(fmt.Sprintf("max(scrape_samples_scraped{%s})", job), windowEnd))
	churnStart, hasChurn := phase(PhaseChurn)
	drainStart, hasDrain := phase(PhaseDrain)
	var churnRPS *float64
	if hasChurn && hasDrain {
		churnRPS = value(fmt.Sprintf("sum(rate(rest_client_requests_total{%s}[%ds]))",
			job, seconds(drainStart.Sub(churnStart))), drainStart)
	}
	info("API requests/s, churn mean", churnRPS)
	info("client throttle p99 s, run", value(fmt.Sprintf(
		"histogram_quantile(0.99, sum by (le) (increase(rest_client_rate_limiter_duration_seconds_bucket{%s}[%ds])))",
		job, run), runEnd))
	// Queue wait is the exporter's own freshness delay: from enqueue to a worker
	// taking the item. Work duration is the processing time of one item.
	queueP99("queue wait p99 s, steady", "workqueue_queue_duration_seconds_bucket", window, windowEnd)
	queueP99("work duration p99 s, steady", "workqueue_work_duration_seconds_bucket", window, windowEnd)
	if hasChurn && hasDrain {
		churn := seconds(drainStart.Sub(churnStart))
		queueP99("queue wait p99 s, churn", "workqueue_queue_duration_seconds_bucket", churn, drainStart)
		queueP99("work duration p99 s, churn", "workqueue_work_duration_seconds_bucket", churn, drainStart)
	}
	info("etcd db bytes, max", value(fmt.Sprintf("max_over_time(max(apiserver_storage_size_bytes)[%ds:30s])", run), runEnd))
	info("apiserver RSS bytes, max", value(fmt.Sprintf(
		`max_over_time(max(process_resident_memory_bytes{job="apiserver"})[%ds:30s])`, run), runEnd))
	return rep, nil
}

// Text renders the table as report.txt shows it.
func (r *Report) Text() string {
	var b strings.Builder
	fmt.Fprintf(&b, "tier %s  workloads %d  pods %d  churn cycles %d\n", r.Tier, r.Workloads, r.Pods, r.ChurnCycles)
	fmt.Fprintf(&b, "%-8s %-22s %14s %14s  %s\n", "phase", "budget", "value", "limit", "result")
	failed := 0
	for _, row := range r.Budgets {
		verdict := "PASS"
		if !row.Pass {
			verdict = "FAIL"
			failed++
		}
		limit := format(&row.Limit)
		fmt.Fprintf(&b, "%-8s %-22s %14s %14s  %s\n", row.Phase, row.Budget+" ("+row.Unit+")", format(row.Value), limit, verdict)
	}
	b.WriteString("\ncontext (no budget)\n")
	for _, line := range r.Context {
		fmt.Fprintf(&b, "  %-34s %s\n", line.Name, line.Value)
	}
	b.WriteString("\n")
	if failed == 0 {
		b.WriteString("PASS  all budgets\n")
	} else {
		fmt.Fprintf(&b, "FAIL  %d budget(s)\n", failed)
	}
	if r.RunDir != "" {
		fmt.Fprintf(&b, "results: %s\n", r.RunDir)
	}
	return b.String()
}

// Write saves report.txt and summary.json in the run directory. It returns
// ErrBudget when a budget failed, after both files are written.
func (r *Report) Write(dir string) error {
	r.RunDir = dir
	if err := os.WriteFile(filepath.Join(dir, ReportFile), []byte(r.Text()), 0o644); err != nil {
		return fmt.Errorf("write %s: %w", ReportFile, err)
	}
	data, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return fmt.Errorf("encode summary: %w", err)
	}
	if err := os.WriteFile(filepath.Join(dir, SummaryFile), data, 0o644); err != nil {
		return fmt.Errorf("write %s: %w", SummaryFile, err)
	}
	if !r.Pass {
		return ErrBudget
	}
	return nil
}

func seconds(d time.Duration) int {
	return max(1, int(d.Seconds()))
}

func format(v *float64) string {
	if v == nil {
		return "-"
	}
	if *v == math.Trunc(*v) && math.Abs(*v) < 1e15 {
		return strconv.FormatInt(int64(*v), 10)
	}
	return strconv.FormatFloat(*v, 'f', 3, 64)
}
