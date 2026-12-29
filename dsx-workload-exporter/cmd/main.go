// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Command dsx-workload-exporter starts the exporter.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/pprof"
	"os"
	"os/signal"
	"syscall"
	"time"

	"go.opentelemetry.io/otel"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"k8s.io/client-go/tools/clientcmd"

	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/adapters/otlp"
	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/app"
	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/bootstrap"
	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/config"
	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/labelevaluator"
	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/labelresolver"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/version"
)

// scrapeTLS says how Prometheus verifies the serving certificate, reading the
// Pod's IP addresses from the POD_IPS environment variable when Prometheus
// verifies those.
func scrapeTLS(cfg config.ScrapeTLSConfig, getenv func(string) string) (app.Scrape, error) {
	scrape := app.Scrape{CAFile: cfg.CAFile, ServerName: cfg.ServerName}
	if cfg.PodIPs {
		ips, err := app.ParsePodIPs(getenv("POD_IPS"))
		if err != nil {
			return app.Scrape{}, fmt.Errorf("metrics.delivery.prometheus.tls.scrape.podIPs reads POD_IPS: %w", err)
		}
		scrape.IPAddresses = ips
	}
	return scrape, nil
}

func main() {
	if err := run(); err != nil {
		slog.Error("DSX workload exporter failed", "error", err)
		os.Exit(1)
	}
}

// run keeps the signal handler's deferred cleanup out of main, since os.Exit skips defers.
func run() error {
	fs := flag.NewFlagSet("dsx-workload-exporter", flag.ContinueOnError)
	address := fs.String("metrics-bind-address", ":8080", "Listen address for metrics and health probes.")
	pprofAddress := fs.String("pprof-bind-address", "", "Listen address for Go pprof profiles; empty disables them. Bind to localhost and reach it with kubectl port-forward.")
	showVersion := fs.Bool("version", false, "Print the exporter version and exit.")
	loader := config.NewLoader(fs, os.LookupEnv)
	switch err := fs.Parse(os.Args[1:]); {
	case errors.Is(err, flag.ErrHelp):
		return nil
	case err != nil:
		return err
	}
	if *showVersion {
		fmt.Println(version.String())
		return nil
	}
	if fs.NArg() != 0 {
		return fmt.Errorf("unexpected arguments: %v", fs.Args())
	}

	cfg, err := loader.Load()
	if err != nil {
		return fmt.Errorf("invalid exporter configuration: %w", err)
	}
	_, err = labelresolver.New(cfg.Metrics.Config, labelresolver.Dependencies{Compiler: labelevaluator.NewCompiler()})
	if err != nil {
		return fmt.Errorf("invalid exporter configuration: %w", err)
	}
	var tlsConfig *tls.Config
	var tlsValid func() error
	if files := cfg.Metrics.Delivery.Prometheus.TLS; files.CertFile != "" {
		scrape, err := scrapeTLS(files.Scrape, os.Getenv)
		if err != nil {
			return fmt.Errorf("invalid exporter configuration: %w", err)
		}
		if tlsConfig, tlsValid, err = app.ServerTLSConfig(files.CertFile, files.KeyFile, scrape); err != nil {
			return fmt.Errorf("invalid exporter configuration: %w", err)
		}
	}
	var push sdkmetric.Reader
	if delivery := cfg.Metrics.Delivery; delivery.Mode == config.DeliveryOTLP {
		if push, err = otlp.NewReader(context.Background(), delivery.OTLP); err != nil {
			return fmt.Errorf("invalid exporter configuration: %w", err)
		}
		// Failed exports are reported here and retried on the next interval.
		otel.SetErrorHandler(otel.ErrorHandlerFunc(func(err error) {
			slog.Error("OTLP metric delivery failed", "endpoint", delivery.OTLP.Endpoint, "error", err)
		}))
	}

	// Falls back to the in-cluster service account when no kubeconfig is found.
	restConfig, err := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(
		clientcmd.NewDefaultClientConfigLoadingRules(), &clientcmd.ConfigOverrides{}).ClientConfig()
	if err != nil {
		return fmt.Errorf("kubernetes client configuration: %w", err)
	}
	components, err := bootstrap.New(cfg, restConfig)
	if err != nil {
		return fmt.Errorf("construct exporter: %w", err)
	}
	components.Push = push
	application, err := app.New(components)
	if err != nil {
		return fmt.Errorf("construct exporter application: %w", err)
	}
	application.TLSConfig, application.TLSValid = tlsConfig, tlsValid

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	// Once shutdown begins, a second signal ends the process.
	context.AfterFunc(ctx, stop)
	if *pprofAddress != "" {
		server := newPprofServer(*pprofAddress)
		context.AfterFunc(ctx, func() { _ = server.Close() })
		// Profiles are diagnostics: a failed listener is logged and the exporter keeps running.
		go func() {
			if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				slog.Error("pprof server stopped", "address", *pprofAddress, "error", err)
			}
		}()
	}
	if ctx.Err() == nil {
		slog.Info("DSX workload exporter starting",
			"version", version.String(), "address", *address, "delivery", cfg.Metrics.Delivery.Mode, "tls", tlsConfig != nil, "labelRules", len(cfg.Metrics.Rules),
			"catalogDefinitions", cfg.KartaDefinitionSource.Catalog.Enabled, "clusterDefinitions", cfg.KartaDefinitionSource.Cluster.Enabled)
	}
	err = application.Serve(ctx, *address)
	if err != nil {
		return err
	}
	slog.Info("DSX workload exporter stopped")
	return nil
}

// newPprofServer serves the Go pprof handlers on address. It is a listener of its
// own, so profiles are never exposed on the metrics port.
func newPprofServer(address string) *http.Server {
	// GET and HEAD only, as net/http/pprof registers them. A method check, not a
	// "GET /path" pattern, because GODEBUG=httpmuxgo121=1 reads that as a literal path.
	readOnly := func(handler http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				w.Header().Set("Allow", "GET, HEAD")
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
				return
			}
			handler(w, r)
		}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/debug/pprof/", readOnly(pprof.Index))
	mux.HandleFunc("/debug/pprof/cmdline", readOnly(pprof.Cmdline))
	mux.HandleFunc("/debug/pprof/profile", readOnly(pprof.Profile))
	mux.HandleFunc("/debug/pprof/symbol", readOnly(pprof.Symbol))
	mux.HandleFunc("/debug/pprof/trace", readOnly(pprof.Trace))
	return &http.Server{Addr: address, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
}
