// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package grafana tests the coverage queries of the karta-load dashboard with the
// pinned promtool. make test-loadtest sets PROMTOOL; without it the test skips.
package grafana

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// coverageTarget names one dashboard query under test: a panel, the legend of
// its target (empty for a stat tile) and the recording rule the test records it as.
type coverageTarget struct {
	panel, legend, record string
}

var coverageTargets = []coverageTarget{
	{panel: "Coverage", record: "coverage"},
	{panel: "Exporter Pod rows", record: "rows"},
	{panel: "Load Pods vs Pods with a row", legend: "Pods with a row", record: "covered"},
	{panel: "Missing and stale rows", legend: "Missing rows", record: "missing"},
	{panel: "Missing and stale rows", legend: "Stale rows", record: "stale"},
}

// coverageCases are promtool unit tests over the recorded queries.
const coverageCases = `
rule_files: [rules.yaml]
evaluation_interval: 1m
tests:
  # Pods A and B exist; the exporter reports A and C. Totals match, identities do not.
  - interval: 1m
    input_series:
      - {series: 'kube_pod_info{namespace="karta-load-0",uid="A",pod="a"}', values: '1x3'}
      - {series: 'kube_pod_info{namespace="karta-load-0",uid="B",pod="b"}', values: '1x3'}
      - {series: 'dsx_workload_pod_info{namespace="karta-load-0",pod_uid="A",pod="exp-1",job="dsx-workload-exporter"}', values: '1x3'}
      - {series: 'dsx_workload_pod_info{namespace="karta-load-0",pod_uid="C",pod="exp-1",job="dsx-workload-exporter"}', values: '1x3'}
      - {series: 'up{job="dsx-workload-exporter"}', values: '1x3'}
    promql_expr_test:
      - {expr: covered, eval_time: 2m, exp_samples: [{labels: covered, value: 1}]}
      - {expr: missing, eval_time: 2m, exp_samples: [{labels: missing, value: 1}]}
      - {expr: stale, eval_time: 2m, exp_samples: [{labels: stale, value: 1}]}
      - {expr: coverage, eval_time: 2m, exp_samples: [{labels: coverage, value: 50}]}
  # The exporter is scraped and has no rows: 0% and every Pod missing.
  - interval: 1m
    input_series:
      - {series: 'kube_pod_info{namespace="karta-load-0",uid="A",pod="a"}', values: '1x3'}
      - {series: 'kube_pod_info{namespace="karta-load-0",uid="B",pod="b"}', values: '1x3'}
      - {series: 'up{job="dsx-workload-exporter"}', values: '1x3'}
    promql_expr_test:
      - {expr: coverage, eval_time: 2m, exp_samples: [{labels: coverage, value: 0}]}
      - {expr: missing, eval_time: 2m, exp_samples: [{labels: missing, value: 2}]}
      - {expr: stale, eval_time: 2m, exp_samples: [{labels: stale, value: 0}]}
      - {expr: rows, eval_time: 2m, exp_samples: [{labels: rows, value: 0}]}
  # The exporter is not scraped: no data, never a reassuring 0 or 100%, and no
  # missing count either.
  - interval: 1m
    input_series:
      - {series: 'kube_pod_info{namespace="karta-load-0",uid="A",pod="a"}', values: '1x3'}
      - {series: 'up{job="dsx-workload-exporter"}', values: '0x3'}
    promql_expr_test:
      - {expr: coverage, eval_time: 2m, exp_samples: []}
      - {expr: missing, eval_time: 2m, exp_samples: []}
      - {expr: stale, eval_time: 2m, exp_samples: []}
      - {expr: rows, eval_time: 2m, exp_samples: []}
  # The exporter is down, but its last rows are still within the lookback: the
  # coverage panels stay empty instead of reading those rows.
  - interval: 1m
    input_series:
      - {series: 'kube_pod_info{namespace="karta-load-0",uid="A",pod="a"}', values: '1x3'}
      - {series: 'kube_pod_info{namespace="karta-load-0",uid="B",pod="b"}', values: '1x3'}
      - {series: 'dsx_workload_pod_info{namespace="karta-load-0",pod_uid="A",pod="exp-1",job="dsx-workload-exporter"}', values: '1x3'}
      - {series: 'dsx_workload_pod_info{namespace="karta-load-0",pod_uid="C",pod="exp-1",job="dsx-workload-exporter"}', values: '1x3'}
      - {series: 'up{job="dsx-workload-exporter"}', values: '0x3'}
    promql_expr_test:
      - {expr: coverage, eval_time: 2m, exp_samples: []}
      - {expr: covered, eval_time: 2m, exp_samples: []}
      - {expr: missing, eval_time: 2m, exp_samples: []}
      - {expr: stale, eval_time: 2m, exp_samples: []}
  # An exporter restart: two exporter Pods report the same Pod; it counts once.
  - interval: 1m
    input_series:
      - {series: 'kube_pod_info{namespace="karta-load-0",uid="A",pod="a"}', values: '1x3'}
      - {series: 'dsx_workload_pod_info{namespace="karta-load-0",pod_uid="A",pod="exp-old",job="dsx-workload-exporter"}', values: '1x3'}
      - {series: 'dsx_workload_pod_info{namespace="karta-load-0",pod_uid="A",pod="exp-new",job="dsx-workload-exporter"}', values: '1x3'}
      - {series: 'up{job="dsx-workload-exporter"}', values: '1x3'}
    promql_expr_test:
      - {expr: coverage, eval_time: 2m, exp_samples: [{labels: coverage, value: 100}]}
      - {expr: rows, eval_time: 2m, exp_samples: [{labels: rows, value: 1}]}
      - {expr: stale, eval_time: 2m, exp_samples: [{labels: stale, value: 0}]}
`

type dashboard struct {
	Templating struct {
		List []struct {
			Name  string `json:"name"`
			Query string `json:"query"`
		} `json:"list"`
	} `json:"templating"`
	Panels []struct {
		Title   string `json:"title"`
		Targets []struct {
			Expr         string `json:"expr"`
			LegendFormat string `json:"legendFormat"`
		} `json:"targets"`
	} `json:"panels"`
}

func TestCoverageQueries(t *testing.T) {
	promtool := os.Getenv("PROMTOOL")
	if promtool == "" {
		t.Skip("PROMTOOL is not set; run make test-loadtest")
	}
	data, err := os.ReadFile("dashboard.json")
	if err != nil {
		t.Fatal(err)
	}
	var d dashboard
	if err := json.Unmarshal(data, &d); err != nil {
		t.Fatal(err)
	}
	vars := map[string]string{}
	for _, v := range d.Templating.List {
		vars["$"+v.Name] = v.Query
	}

	var rules strings.Builder
	rules.WriteString("groups:\n  - name: coverage\n    rules:\n")
	found := map[string]bool{}
	for _, p := range d.Panels {
		for _, target := range p.Targets {
			i := slices.IndexFunc(coverageTargets, func(c coverageTarget) bool {
				return c.panel == p.Title && c.legend == target.LegendFormat
			})
			if i < 0 {
				continue
			}
			name := coverageTargets[i].record
			expr := target.Expr
			for k, v := range vars {
				expr = strings.ReplaceAll(expr, k, v)
			}
			quoted, _ := json.Marshal(expr) // a JSON string is a valid YAML string
			rules.WriteString("      - record: " + name + "\n        expr: " + string(quoted) + "\n")
			found[name] = true
		}
	}
	if len(found) != len(coverageTargets) {
		t.Fatalf("found queries %v, want all of %v: a panel was renamed", found, coverageTargets)
	}

	dir := t.TempDir()
	for name, content := range map[string]string{"rules.yaml": rules.String(), "test.yaml": coverageCases} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	cmd := exec.Command(promtool, "test", "rules", "test.yaml")
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("promtool test rules: %v\n%s", err, out)
	}
}
