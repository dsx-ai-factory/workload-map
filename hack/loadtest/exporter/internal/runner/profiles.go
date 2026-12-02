// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package runner

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/google/pprof/profile"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/portforward"
	"k8s.io/client-go/transport/spdy"
	"k8s.io/streaming/pkg/httpstream"

	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/config"
)

// Profiler saves Go profiles of the newest exporter Pod. The chart binds pprof to
// the Pod's localhost, so every capture goes through an API server port-forward;
// that works the same from a Job in the cluster and from a laptop.
type Profiler struct {
	rest     *rest.Config
	kube     kubernetes.Interface
	exporter config.Exporter
	dir      string
	log      *slog.Logger
}

var (
	// ErrNoExporterPod is returned when no running exporter Pod exists.
	ErrNoExporterPod = errors.New("no exporter Pod")
	// errForwardTimeout is returned when a port-forward is not ready in time.
	errForwardTimeout = errors.New("not ready")
	// forwardSetupTimeout bounds a port-forward setup; a variable so tests can shorten it.
	forwardSetupTimeout = time.Minute
)

// NewProfiler returns a profiler that writes <label>-<kind>.pb.gz files to dir.
func NewProfiler(restCfg *rest.Config, exporter config.Exporter, dir string, log *slog.Logger) (*Profiler, error) {
	kube, err := kubernetes.NewForConfig(restCfg)
	if err != nil {
		return nil, fmt.Errorf("kubernetes client: %w", err)
	}
	return &Profiler{rest: restCfg, kube: kube, exporter: exporter, dir: dir, log: log}, nil
}

// Snapshot saves heap, allocs and goroutine profiles and returns the live heap
// in bytes, with any allocs or goroutine capture error. The heap profile runs a
// GC first (gc=1), so it is the live heap, not the heap at whatever collection
// ran last; with a high GOMEMLIMIT that can be minutes old.
func (p *Profiler) Snapshot(ctx context.Context, label string) (int64, error) {
	base, stop, err := p.forward(ctx)
	if err != nil {
		return 0, err
	}
	defer stop()
	if err := p.fetch(ctx, base+"/heap?gc=1", label+"-heap", 2*time.Minute); err != nil {
		return 0, err
	}
	data, err := os.ReadFile(filepath.Join(p.dir, label+"-heap.pb.gz"))
	if err != nil {
		return 0, err
	}
	live, err := liveHeap(data)
	if err != nil {
		return 0, err
	}
	// The live heap stands on its own; a failed allocs or goroutine capture is
	// returned next to it, not instead of it.
	var errs []error
	for _, kind := range []string{"allocs", "goroutine"} {
		if err := p.fetch(ctx, base+"/"+kind, label+"-"+kind, 2*time.Minute); err != nil {
			errs = append(errs, err)
		}
	}
	return live, errors.Join(errs...)
}

// CPU saves a CPU profile over d as <label>-cpu.pb.gz.
func (p *Profiler) CPU(ctx context.Context, label string, d time.Duration) error {
	base, stop, err := p.forward(ctx)
	if err != nil {
		return err
	}
	defer stop()
	seconds := strconv.Itoa(int(d.Seconds()))
	return p.fetch(ctx, base+"/profile?seconds="+seconds, label+"-cpu", d+time.Minute)
}

// fetch saves one profile endpoint as <name>.pb.gz.
func (p *Profiler) fetch(ctx context.Context, url, name string, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return fmt.Errorf("pprof %s: %w", name, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("pprof %s: %s", name, resp.Status)
	}
	if err := os.MkdirAll(p.dir, 0o755); err != nil {
		return err
	}
	// Into a temporary file first: a download that drops halfway must not replace
	// a complete profile of an earlier capture.
	f, err := os.CreateTemp(p.dir, name+".*.tmp")
	if err != nil {
		return err
	}
	_, err = io.Copy(f, resp.Body)
	if err = errors.Join(err, f.Close()); err != nil {
		return errors.Join(fmt.Errorf("pprof %s: %w", name, err), os.Remove(f.Name()))
	}
	return os.Rename(f.Name(), filepath.Join(p.dir, name+".pb.gz"))
}

// forward opens a port-forward to the pprof port of the newest exporter Pod and
// returns the base URL of the profiles and a function that closes the forward.
func (p *Profiler) forward(ctx context.Context) (string, func(), error) {
	lookup, cancelLookup := context.WithTimeout(ctx, 30*time.Second)
	pod, err := newestPod(lookup, p.kube, p.exporter)
	cancelLookup()
	if err != nil {
		return "", nil, err
	}
	target, err := url.Parse(p.rest.Host)
	if err != nil {
		return "", nil, fmt.Errorf("API server address %q: %w", p.rest.Host, err)
	}
	target = target.JoinPath("api/v1/namespaces", p.exporter.Namespace, "pods", pod, "portforward")
	transport, upgrader, err := spdy.RoundTripperFor(p.rest)
	if err != nil {
		return "", nil, fmt.Errorf("port-forward transport: %w", err)
	}
	spdyDialer := spdy.NewDialerForStreaming(upgrader, &http.Client{Transport: transport}, http.MethodPost, target)
	// WebSockets first, as kubectl does; SPDY for API servers that do not upgrade.
	tunnel, err := portforward.NewSPDYOverWebsocketDialerForStreaming(target, p.rest)
	if err != nil {
		return "", nil, fmt.Errorf("port-forward dialer: %w", err)
	}
	dialer := portforward.NewFallbackDialerForStreaming(tunnel, spdyDialer, func(err error) bool {
		return httpstream.IsUpgradeFailure(err) || httpstream.IsHTTPSProxyError(err)
	})

	fctx, cancel := context.WithCancel(ctx)
	ready := make(chan struct{})
	fw, err := portforward.NewOnAddressesForStreamingWithContext(fctx, dialer, []string{"127.0.0.1"},
		[]string{"0:" + strconv.Itoa(p.exporter.Pprof.Port)}, ready, io.Discard, io.Discard)
	if err != nil {
		cancel()
		return "", nil, fmt.Errorf("port-forward to %s: %w", pod, err)
	}
	done := make(chan error, 1)
	go func() { done <- fw.ForwardPorts() }()
	// The timer bounds the whole setup, the upgrade included. The dial does not
	// honor fctx, so a server that accepts the connection and never upgrades it
	// leaves ForwardPorts blocked; forward returns anyway, and that goroutine ends
	// when the stalled connection does.
	timeout := time.NewTimer(forwardSetupTimeout)
	defer timeout.Stop()
	select {
	case <-ready:
	case err := <-done:
		cancel()
		return "", nil, fmt.Errorf("port-forward to %s: %w", pod, err)
	case <-timeout.C:
		cancel()
		return "", nil, fmt.Errorf("port-forward to %s: %w after %s", pod, errForwardTimeout, forwardSetupTimeout)
	}
	ports, err := fw.GetPorts()
	if err != nil || len(ports) == 0 {
		cancel()
		return "", nil, fmt.Errorf("port-forward to %s: no local port: %w", pod, err)
	}
	return fmt.Sprintf("http://127.0.0.1:%d/debug/pprof", ports[0].Local), cancel, nil
}

// liveHeap sums the inuse_space samples of a heap profile.
func liveHeap(data []byte) (int64, error) {
	prof, err := profile.ParseData(data)
	if err != nil {
		return 0, fmt.Errorf("parse heap profile: %w", err)
	}
	index := -1
	for i, st := range prof.SampleType {
		if st.Type == "inuse_space" {
			index = i
		}
	}
	if index < 0 {
		return 0, errors.New("heap profile has no inuse_space samples")
	}
	var total int64
	for _, s := range prof.Sample {
		total += s.Value[index]
	}
	return total, nil
}

// newestPod is the newest Running exporter Pod that is not being deleted. A
// Pending Pod of a rollout cannot serve profiles or metrics yet.
func newestPod(ctx context.Context, kube kubernetes.Interface, exporter config.Exporter) (string, error) {
	pods, err := kube.CoreV1().Pods(exporter.Namespace).List(ctx, metav1.ListOptions{
		LabelSelector: "app.kubernetes.io/name=" + exporter.Name,
	})
	if err != nil {
		return "", fmt.Errorf("list exporter Pods: %w", err)
	}
	var newest string
	var created time.Time
	for _, pod := range pods.Items {
		if pod.DeletionTimestamp == nil && pod.Status.Phase == corev1.PodRunning && pod.CreationTimestamp.After(created) {
			newest, created = pod.Name, pod.CreationTimestamp.Time
		}
	}
	if newest == "" {
		return "", fmt.Errorf("%w in %s", ErrNoExporterPod, exporter.Namespace)
	}
	return newest, nil
}
