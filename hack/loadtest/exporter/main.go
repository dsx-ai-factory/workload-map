// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Command loadtest runs the exporter scale test. It runs as a Job in the scale
// test cluster (see chart/), and from a laptop with the current kubeconfig.
//
//	loadtest run      run every phase and write the report
//	loadtest report   build the report of a finished run again
//	loadtest profile  save CPU, heap, allocs and goroutine profiles of the exporter
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"

	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/config"
	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/report"
	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/runner"
)

const usage = `usage: loadtest <command> [flags]

commands:
  run      run every phase and write the report (exits 1 when a budget fails)
  report   build the report of a finished run again (exits 1 when a budget fails)
  profile  save CPU, heap, allocs and goroutine profiles of the running exporter

Run "loadtest <command> -h" for the flags of a command.`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))

	var err error
	switch cmd, args := os.Args[1], os.Args[2:]; cmd {
	case "run":
		err = runCmd(ctx, args, log)
	case "report":
		err = reportCmd(ctx, args)
	case "profile":
		err = profileCmd(ctx, args, log)
	default:
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	switch {
	case errors.Is(err, report.ErrBudget):
		os.Exit(1)
	case err != nil:
		log.Error(err.Error())
		os.Exit(1)
	}
}

func runCmd(ctx context.Context, args []string, log *slog.Logger) error {
	fs := flag.NewFlagSet("run", flag.ExitOnError)
	configPath := fs.String("config", "/etc/loadtest/config.yaml", "scale test config, as the chart renders it")
	results := fs.String("results", "/results", "directory that holds one subdirectory per run")
	name := fs.String("run-name", "", "name of the run directory (default <tier>-<time>)")
	promURL := fs.String("prometheus-url", "", "Prometheus URL (default prometheus.url of the config)")
	_ = fs.Parse(args)

	cfg, err := config.Load(*configPath)
	if err != nil {
		return err
	}
	if *promURL != "" {
		cfg.Prometheus.URL = *promURL
	}
	if *name == "" {
		*name = cfg.Tier + "-" + time.Now().Format("20060102-150405")
	}
	restCfg, err := restConfig()
	if err != nil {
		return err
	}
	prom, err := runner.NewPrometheus(cfg.Prometheus.URL)
	if err != nil {
		return err
	}
	r, err := runner.New(cfg, restCfg, prom, filepath.Join(*results, *name), os.Stdout, log)
	if err != nil {
		return err
	}
	return r.Run(ctx)
}

func reportCmd(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("report", flag.ExitOnError)
	dir := fs.String("run-dir", "", "results directory of the run (required)")
	promURL := fs.String("prometheus-url", "http://localhost:9090", "Prometheus URL")
	_ = fs.Parse(args)
	if *dir == "" {
		return errors.New("report: --run-dir is required")
	}
	rec, err := report.LoadRecord(*dir)
	if err != nil {
		return err
	}
	prom, err := runner.NewPrometheus(*promURL)
	if err != nil {
		return err
	}
	// A finished run has a report phase; an interrupted one reports up to now.
	rep, err := report.Build(ctx, rec, prom, time.Now())
	if err != nil {
		return err
	}
	err = rep.Write(*dir)
	fmt.Print(rep.Text())
	return err
}

func profileCmd(ctx context.Context, args []string, log *slog.Logger) error {
	fs := flag.NewFlagSet("profile", flag.ExitOnError)
	out := fs.String("out", "", "directory for the profiles (required)")
	label := fs.String("label", "manual-"+time.Now().Format("150405"), "file name prefix")
	seconds := fs.Duration("cpu", 30*time.Second, "CPU profile duration")
	namespace := fs.String("namespace", "karta-system", "exporter namespace")
	name := fs.String("name", "dsx-workload-exporter", "exporter name (app.kubernetes.io/name label)")
	port := fs.Int("port", 6060, "exporter pprof port")
	_ = fs.Parse(args)
	if *out == "" {
		return errors.New("profile: --out is required")
	}
	restCfg, err := restConfig()
	if err != nil {
		return err
	}
	exporter := config.Exporter{Namespace: *namespace, Name: *name, Pprof: config.Pprof{Enabled: true, Port: *port}}
	p, err := runner.NewProfiler(restCfg, exporter, *out, log)
	if err != nil {
		return err
	}
	log.Info("CPU profile", "label", *label, "duration", *seconds)
	if err := p.CPU(ctx, *label, *seconds); err != nil {
		return err
	}
	live, err := p.Snapshot(ctx, *label)
	if err != nil {
		return err
	}
	log.Info("saved profiles", "dir", *out, "liveHeap", live)
	return nil
}

// restConfig uses the in-cluster config in a Pod and the current kubeconfig elsewhere.
func restConfig() (*rest.Config, error) {
	cfg, err := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(
		clientcmd.NewDefaultClientConfigLoadingRules(), &clientcmd.ConfigOverrides{}).ClientConfig()
	if err != nil {
		return nil, fmt.Errorf("kubernetes config: %w", err)
	}
	cfg.QPS, cfg.Burst = 50, 100
	return cfg, nil
}
