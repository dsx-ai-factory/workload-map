// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package config reads the scale test settings that the Helm chart renders into
// the runner ConfigMap, and turns them into a per-namespace workload plan.
package config

import (
	"errors"
	"fmt"
	"os"

	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/yaml"
)

// Config is the scale test configuration. Field names match the test section of
// the chart values, so chart/values.yaml documents every field.
type Config struct {
	Tier            string     `json:"tier"`
	Scale           Scale      `json:"scale"`
	Mix             Mix        `json:"mix"`
	PodsPerWorkload int        `json:"podsPerWorkload"`
	WorkloadImage   string     `json:"workloadImage"`
	Create          Create     `json:"create"`
	Phases          Phases     `json:"phases"`
	Exporter        Exporter   `json:"exporter"`
	Prometheus      Prometheus `json:"prometheus"`
	Grafana         Grafana    `json:"grafana"`
	Budgets         Budgets    `json:"budgets"`
}

// Scale is the size of the test. Pods counts Pods, not workloads.
type Scale struct {
	Pods        int `json:"pods"`
	Nodes       int `json:"nodes"`
	Namespaces  int `json:"namespaces"`
	PodsPerNode int `json:"podsPerNode"`
}

// Mix is the share of Pods for each workload type, in percent.
type Mix struct {
	Deployment      int `json:"deployment"`
	Job             int `json:"job"`
	JobSet          int `json:"jobSet"`
	LeaderWorkerSet int `json:"leaderWorkerSet"`
	Pod             int `json:"pod"`
}

// Create is the client rate of the runner while it creates the workload roots.
type Create struct {
	QPS   float32 `json:"qps"`
	Burst int     `json:"burst"`
}

// Phases controls which phases run and for how long.
type Phases struct {
	Start   string          `json:"start"`
	Steady  metav1.Duration `json:"steady"`
	Churn   Churn           `json:"churn"`
	Recover bool            `json:"recover"`
	Timeout metav1.Duration `json:"timeout"`
}

// Churn replaces Percent of the roots and fails FailPercent of the Running Pods
// every Interval, for Duration.
type Churn struct {
	Percent     int             `json:"percent"`
	FailPercent int             `json:"failPercent"`
	Interval    metav1.Duration `json:"interval"`
	Duration    metav1.Duration `json:"duration"`
	CPUProfile  metav1.Duration `json:"cpuProfile"`
}

// Exporter names the exporter Deployment under test.
type Exporter struct {
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
	Pprof     Pprof  `json:"pprof"`
}

// Pprof is the exporter profile endpoint, reached through a port-forward.
type Pprof struct {
	Enabled bool `json:"enabled"`
	Port    int  `json:"port"`
}

// Prometheus is the Prometheus that scrapes the exporter and the control plane.
type Prometheus struct {
	URL string `json:"url"`
}

// Grafana receives a phase annotation at the start of every phase. An empty URL
// turns the annotations off. The admin credentials come from a Secret, as
// kube-prometheus-stack generates them.
type Grafana struct {
	URL             string `json:"url"`
	SecretNamespace string `json:"secretNamespace"`
	SecretName      string `json:"secretName"`
}

// Budgets are the pass/fail limits of the report.
type Budgets struct {
	Sync                 metav1.Duration   `json:"sync"`
	Memory               resource.Quantity `json:"memory"`
	Scrape               metav1.Duration   `json:"scrape"`
	APIRequestsPerSecond float64           `json:"apiRequestsPerSecond"`
	Drain                metav1.Duration   `json:"drain"`
	Recover              metav1.Duration   `json:"recover"`
}

// Plan is the number of roots of each type in every load namespace.
type Plan struct {
	Deployments      int `json:"deployments"`
	Jobs             int `json:"jobs"`
	JobSets          int `json:"jobSets"`
	LeaderWorkerSets int `json:"leaderWorkerSets"`
	Pods             int `json:"pods"`
	Workloads        int `json:"workloads"`
	ExpectedPods     int `json:"expectedPods"`
}

// Start phases.
const (
	StartCreate = "create"
	StartSteady = "steady"
	StartChurn  = "churn"
)

// ErrInvalid wraps every validation failure.
var ErrInvalid = errors.New("invalid scale test config")

// Load reads and validates a config file.
func Load(path string) (Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Config{}, fmt.Errorf("read config: %w", err)
	}
	var cfg Config
	if err := yaml.UnmarshalStrict(data, &cfg); err != nil {
		return Config{}, fmt.Errorf("parse config %s: %w", path, err)
	}
	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// Validate reports the first setting that cannot produce a run.
func (c Config) Validate() error {
	sum := c.Mix.Deployment + c.Mix.Job + c.Mix.JobSet + c.Mix.LeaderWorkerSet + c.Mix.Pod
	switch {
	case min(c.Mix.Deployment, c.Mix.Job, c.Mix.JobSet, c.Mix.LeaderWorkerSet, c.Mix.Pod) < 0:
		return fmt.Errorf("%w: mix shares must not be negative", ErrInvalid)
	case sum != 100:
		return fmt.Errorf("%w: the mix sums to %d, not 100", ErrInvalid, sum)
	case c.Scale.Pods <= 0 || c.Scale.Nodes <= 0 || c.Scale.Namespaces <= 0 || c.Scale.PodsPerNode <= 0:
		return fmt.Errorf("%w: scale.pods, nodes, namespaces and podsPerNode must be positive", ErrInvalid)
	case c.Scale.Nodes*c.Scale.PodsPerNode < c.Scale.Pods:
		return fmt.Errorf("%w: %d nodes x %d Pods hold fewer than %d Pods",
			ErrInvalid, c.Scale.Nodes, c.Scale.PodsPerNode, c.Scale.Pods)
	case c.PodsPerWorkload <= 0:
		return fmt.Errorf("%w: podsPerWorkload must be positive", ErrInvalid)
	case c.Create.QPS <= 0 || c.Create.Burst <= 0:
		return fmt.Errorf("%w: create.qps and create.burst must be positive", ErrInvalid)
	case c.Phases.Start != StartCreate && c.Phases.Start != StartSteady && c.Phases.Start != StartChurn:
		return fmt.Errorf("%w: phases.start %q: use create, steady or churn", ErrInvalid, c.Phases.Start)
	case c.Phases.Timeout.Duration <= 0:
		return fmt.Errorf("%w: phases.timeout must be positive", ErrInvalid)
	case c.Phases.Churn.Percent < 0 || c.Phases.Churn.Percent > 100 ||
		c.Phases.Churn.FailPercent < 0 || c.Phases.Churn.FailPercent > 100:
		return fmt.Errorf("%w: churn percentages must be between 0 and 100", ErrInvalid)
	case c.Phases.Churn.Percent > 0 && c.Phases.Churn.Interval.Duration <= 0:
		return fmt.Errorf("%w: phases.churn.interval must be positive", ErrInvalid)
	case c.Exporter.Namespace == "" || c.Exporter.Name == "":
		return fmt.Errorf("%w: exporter.namespace and exporter.name are required", ErrInvalid)
	case c.Prometheus.URL == "":
		return fmt.Errorf("%w: prometheus.url is required", ErrInvalid)
	case c.Plan().ExpectedPods == 0:
		return fmt.Errorf("%w: %d Pods over %d namespaces plan no workload; raise scale.pods or lower scale.namespaces",
			ErrInvalid, c.Scale.Pods, c.Scale.Namespaces)
	case c.Grafana.URL != "" && (c.Grafana.SecretNamespace == "" || c.Grafana.SecretName == ""):
		return fmt.Errorf("%w: grafana.url needs grafana.secretNamespace and grafana.secretName", ErrInvalid)
	}
	return nil
}

// Plan splits the Pods of the tier over the namespaces by the mix. Each count
// rounds down, so ExpectedPods can be slightly below Scale.Pods.
func (c Config) Plan() Plan {
	if c.Scale.Namespaces <= 0 || c.PodsPerWorkload <= 0 {
		return Plan{}
	}
	perNamespace := func(percent, podsEach int) int {
		return c.Scale.Pods * percent / 100 / c.Scale.Namespaces / podsEach
	}
	p := Plan{
		Deployments:      perNamespace(c.Mix.Deployment, c.PodsPerWorkload),
		Jobs:             perNamespace(c.Mix.Job, c.PodsPerWorkload),
		JobSets:          perNamespace(c.Mix.JobSet, c.PodsPerWorkload),
		LeaderWorkerSets: perNamespace(c.Mix.LeaderWorkerSet, c.PodsPerWorkload),
		Pods:             perNamespace(c.Mix.Pod, 1),
	}
	owned := p.Deployments + p.Jobs + p.JobSets + p.LeaderWorkerSets
	p.Workloads = c.Scale.Namespaces * (owned + p.Pods)
	p.ExpectedPods = c.Scale.Namespaces * (owned*c.PodsPerWorkload + p.Pods)
	return p
}
