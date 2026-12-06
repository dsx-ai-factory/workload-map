// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package config

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

const validConfig = `
tier: 10k
scale: {pods: 10000, nodes: 50, namespaces: 20, podsPerNode: 200}
mix: {deployment: 35, job: 15, jobSet: 35, leaderWorkerSet: 10, pod: 5}
podsPerWorkload: 4
workloadImage: registry.k8s.io/pause:3.10
create: {qps: 50, burst: 100}
phases:
  start: create
  steady: 10m
  churn: {percent: 5, failPercent: 1, interval: 1m, duration: 15m, cpuProfile: 2m}
  recover: true
  timeout: 1h
exporter: {namespace: karta-system, name: dsx-workload-exporter, pprof: {enabled: true, port: 6060}}
prometheus: {url: "http://prometheus-operated.loadtest-monitoring.svc:9090"}
grafana: {url: "http://loadtest-grafana.loadtest-monitoring.svc", secretNamespace: loadtest-monitoring, secretName: loadtest-grafana}
budgets: {sync: 2m, memory: 512Mi, scrape: 5s, apiRequestsPerSecond: 20, drain: 1m, recover: 2m}
`

func writeConfig(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestLoad(t *testing.T) {
	cfg, err := Load(writeConfig(t, validConfig))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got := cfg.Phases.Steady.Duration; got != 10*time.Minute {
		t.Errorf("steady = %v, want 10m", got)
	}
	if got := cfg.Budgets.Memory.Value(); got != 512*1024*1024 {
		t.Errorf("memory budget = %d, want 512Mi", got)
	}
	if got := cfg.Budgets.Scrape.Duration; got != 5*time.Second {
		t.Errorf("scrape budget = %v, want 5s", got)
	}
}

func TestLoadRejectsUnknownField(t *testing.T) {
	if _, err := Load(writeConfig(t, validConfig+"typo: 1\n")); err == nil {
		t.Fatal("Load accepted an unknown field")
	}
}

func TestValidate(t *testing.T) {
	base, err := Load(writeConfig(t, validConfig))
	if err != nil {
		t.Fatal(err)
	}
	tests := map[string]func(*Config){
		"mix not 100":       func(c *Config) { c.Mix.Pod = 6 },
		"too few nodes":     func(c *Config) { c.Scale.Nodes = 10 },
		"no namespaces":     func(c *Config) { c.Scale.Namespaces = 0 },
		"unknown start":     func(c *Config) { c.Phases.Start = "sync" },
		"churn over 100":    func(c *Config) { c.Phases.Churn.Percent = 101 },
		"no churn interval": func(c *Config) { c.Phases.Churn.Interval.Duration = 0 },
		"no prometheus":     func(c *Config) { c.Prometheus.URL = "" },
		"no create rate":    func(c *Config) { c.Create.QPS = 0 },
		"grafana no secret": func(c *Config) { c.Grafana.SecretName = "" },
		// Sums to 100, so only the negative-share check can reject it.
		"negative share": func(c *Config) { c.Mix = Mix{Deployment: -100, Job: 200} },
		"empty plan":     func(c *Config) { c.Scale.Pods = 1 },
	}
	for name, mutate := range tests {
		t.Run(name, func(t *testing.T) {
			cfg := base
			mutate(&cfg)
			if err := cfg.Validate(); !errors.Is(err, ErrInvalid) {
				t.Fatalf("Validate = %v, want ErrInvalid", err)
			}
		})
	}
}

func TestPlan(t *testing.T) {
	cfg, err := Load(writeConfig(t, validConfig))
	if err != nil {
		t.Fatal(err)
	}
	want := Plan{
		Deployments:      43, // 10000 * 35% / 20 namespaces / 4 Pods
		Jobs:             18,
		JobSets:          43,
		LeaderWorkerSets: 12,
		Pods:             25,
		Workloads:        20 * (43 + 18 + 43 + 12 + 25),
		ExpectedPods:     20 * ((43+18+43+12)*4 + 25),
	}
	if got := cfg.Plan(); got != want {
		t.Fatalf("Plan = %+v, want %+v", got, want)
	}
}
