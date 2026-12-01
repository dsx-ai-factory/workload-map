// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package runner runs one scale test against a prepared cluster, phase by phase:
//
//	create   create the load namespaces and the workload roots
//	sync     wait until every load Pod has a dsx_workload_pod_info row
//	steady   nothing changes for phases.steady
//	churn    replace a share of the roots and fail a share of the Pods, each cycle
//	drain    wait until the exporter queues are empty and the rows match again
//	recover  restart the exporter and wait until the rows match again
//
// It records every phase start in phases.json and ends with the budget report.
package runner

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sync/errgroup"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/wait"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/util/retry"

	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/config"
	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/report"
	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/workloads"
)

// Runner runs the phases of one scale test.
type Runner struct {
	cfg  config.Config
	plan config.Plan
	kube kubernetes.Interface
	// load creates and replaces the workloads at create.qps, so the load rate is
	// the configured one and not the rate of the runner's own reads.
	load dynamic.Interface
	// meta lists metadata only, for the owner chains of every load Pod.
	meta metadata.Interface
	prom report.Querier
	// annotations tracks Grafana markers posted in the background.
	annotations sync.WaitGroup
	profiler    *Profiler
	dir         string
	rec         *report.Record
	out         io.Writer
	log         *slog.Logger
}

// apiBackoff spaces the attempts of retryAPI; a variable so tests can shorten it.
var apiBackoff = wait.Backoff{Duration: 2 * time.Second, Factor: 2, Steps: 5, Cap: 30 * time.Second}

const (
	pollInterval = 15 * time.Second
	// loadNamespaces matches every namespace the runner creates.
	loadNamespaces = `namespace=~"karta-load-[0-9]+"`
	restartedAt    = "kubectl.kubernetes.io/restartedAt"
)

// New returns a runner that writes its results to dir and prints the report to out.
func New(cfg config.Config, restCfg *rest.Config, prom report.Querier, dir string, out io.Writer, log *slog.Logger) (*Runner, error) {
	kube, err := kubernetes.NewForConfig(restCfg)
	if err != nil {
		return nil, fmt.Errorf("kubernetes client: %w", err)
	}
	loadCfg := rest.CopyConfig(restCfg)
	loadCfg.QPS, loadCfg.Burst = cfg.Create.QPS, cfg.Create.Burst
	load, err := dynamic.NewForConfig(loadCfg)
	if err != nil {
		return nil, fmt.Errorf("load client: %w", err)
	}
	meta, err := metadata.NewForConfig(restCfg)
	if err != nil {
		return nil, fmt.Errorf("metadata client: %w", err)
	}
	return &Runner{
		cfg:      cfg,
		plan:     cfg.Plan(),
		kube:     kube,
		load:     load,
		meta:     meta,
		prom:     prom,
		profiler: &Profiler{rest: restCfg, kube: kube, exporter: cfg.Exporter, dir: filepath.Join(dir, "pprof"), log: log},
		dir:      dir,
		rec:      report.NewRecord(cfg),
		out:      out,
		log:      log,
	}, nil
}

// Run runs every configured phase, then writes the report. It returns
// report.ErrBudget when a budget failed.
func (r *Runner) Run(ctx context.Context) error {
	defer r.annotations.Wait()
	if err := os.MkdirAll(r.dir, 0o755); err != nil {
		return fmt.Errorf("results directory: %w", err)
	}
	p := r.plan
	r.log.Info("plan", "tier", r.cfg.Tier, "workloads", p.Workloads, "pods", p.ExpectedPods,
		"namespaces", r.cfg.Scale.Namespaces, "results", r.dir)
	r.log.Info("per namespace", "deployments", p.Deployments, "jobs", p.Jobs, "jobSets", p.JobSets,
		"leaderWorkerSets", p.LeaderWorkerSets, "pods", p.Pods)
	if err := r.checkNodes(ctx); err != nil {
		return err
	}
	// A new exporter Pod, or a new Prometheus, can take minutes to reach its first
	// scrape. Until then no row is visible, and the sync phase would measure
	// Prometheus target discovery instead of the exporter.
	if err := r.waitUntil(ctx, "Prometheus to scrape the exporter", r.isExporterScraped); err != nil {
		return err
	}

	switch r.cfg.Phases.Start {
	case config.StartCreate:
		if err := r.create(ctx); err != nil {
			return err
		}
		if err := r.sync(ctx); err != nil {
			return err
		}
	default:
		// A reused load still needs a settled exporter: steady must not include its startup sync.
		if err := r.waitUntil(ctx, "the exporter to settle on every load Pod", r.isExporterSettled); err != nil {
			return err
		}
	}
	if r.cfg.Phases.Start != config.StartChurn {
		if err := r.steady(ctx); err != nil {
			return err
		}
	}
	if err := r.churn(ctx); err != nil {
		return err
	}
	if _, ok := r.rec.Marks[report.MarkDrained]; ok {
		r.snapshot(ctx, "drained")
	}
	if r.cfg.Phases.Recover {
		if err := r.recover(ctx); err != nil {
			return err
		}
		r.snapshot(ctx, "recovered")
	}

	r.phase(ctx, report.PhaseReport)
	rep, err := report.Build(ctx, r.rec, r.prom, time.Now())
	if err != nil {
		return err
	}
	err = rep.Write(r.dir)
	fmt.Fprint(r.out, rep.Text())
	return err
}

// phase records the start of a phase and marks it on the Grafana dashboard.
func (r *Runner) phase(ctx context.Context, name string) {
	r.log.Info("phase " + name)
	r.rec.Phases[name] = time.Now()
	r.save()
	if r.cfg.Grafana.URL == "" {
		return
	}
	// A marker is best effort, and in the background: a slow Grafana must not add
	// to the phase that starts here, such as the measured drain.
	at := r.rec.Phases[name]
	r.annotations.Go(func() {
		err := annotate(context.WithoutCancel(ctx), r.kube, r.cfg.Grafana, at,
			[]string{"karta-load", name}, name+" - tier "+r.cfg.Tier)
		if err != nil {
			r.log.Warn("  grafana annotation failed (ignored)", "err", err)
		}
	})
}

// mark records a point inside a phase.
func (r *Runner) mark(name string) {
	r.rec.Marks[name] = time.Now()
	r.save()
}

func (r *Runner) save() {
	if err := r.rec.Save(r.dir); err != nil {
		r.log.Error("save the run record", "err", err)
	}
}

func (r *Runner) checkNodes(ctx context.Context) error {
	var nodes *corev1.NodeList
	err := retryAPI(ctx, func(ctx context.Context) (err error) {
		nodes, err = r.kube.CoreV1().Nodes().List(ctx, metav1.ListOptions{LabelSelector: workloads.NodeLabel + "=true", ResourceVersion: "0"})
		return err
	})
	if err != nil {
		return fmt.Errorf("list the KWOK nodes: %w", err)
	}
	if capacity := len(nodes.Items) * r.cfg.Scale.PodsPerNode; capacity < r.plan.ExpectedPods {
		return fmt.Errorf("%d KWOK nodes hold %d Pods, fewer than %d; run make loadtest-up with the same tier",
			len(nodes.Items), capacity, r.plan.ExpectedPods)
	}
	return nil
}

// create removes the load of an earlier run, then creates the namespaces and every root.
func (r *Runner) create(ctx context.Context) error {
	r.phase(ctx, report.PhaseCreate)
	if err := r.deleteLoadNamespaces(ctx); err != nil {
		return err
	}
	type item struct {
		kind      workloads.Kind
		namespace string
		name      string
	}
	counts := []struct {
		kind  workloads.Kind
		count int
	}{
		{workloads.Deployment, r.plan.Deployments},
		{workloads.Job, r.plan.Jobs},
		{workloads.JobSet, r.plan.JobSets},
		{workloads.LeaderWorkerSet, r.plan.LeaderWorkerSets},
		{workloads.Pod, r.plan.Pods},
	}
	var items []item
	for n := range r.cfg.Scale.Namespaces {
		ns := workloads.NamespaceName(n)
		err := retryAPI(ctx, func(ctx context.Context) error {
			_, err := r.kube.CoreV1().Namespaces().Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{
				Name: ns, Labels: map[string]string{workloads.TargetLabel: "true"},
			}}, metav1.CreateOptions{})
			if apierrors.IsAlreadyExists(err) {
				return nil
			}
			return err
		})
		if err != nil {
			return fmt.Errorf("create namespace %s: %w", ns, err)
		}
		for _, c := range counts {
			for i := 1; i <= c.count; i++ {
				items = append(items, item{c.kind, ns, c.kind.Name(i)})
			}
		}
	}

	r.log.Info("creating roots", "count", len(items), "qps", r.cfg.Create.QPS, "burst", r.cfg.Create.Burst)
	var done atomic.Int64
	g, gctx := errgroup.WithContext(ctx)
	// The client rate limiter sets the pace; the limit only bounds open requests.
	g.SetLimit(max(1, r.cfg.Create.Burst))
	for _, it := range items {
		g.Go(func() error {
			if err := r.createRoot(gctx, it.kind, it.namespace, it.name); err != nil {
				return err
			}
			if n := done.Add(1); n%1000 == 0 {
				r.log.Info("  created", "roots", n, "of", len(items))
			}
			return nil
		})
	}
	return g.Wait()
}

func (r *Runner) createRoot(ctx context.Context, kind workloads.Kind, namespace, name string) error {
	obj, err := kind.Render(namespace, name, r.cfg.PodsPerWorkload, r.cfg.WorkloadImage)
	if err != nil {
		return err
	}
	err = retryAPI(ctx, func(ctx context.Context) error {
		_, err := r.load.Resource(kind.Resource).Namespace(namespace).Create(ctx, obj, metav1.CreateOptions{})
		// A retry after a timed-out create that went through finds the object.
		if apierrors.IsAlreadyExists(err) {
			return nil
		}
		return err
	})
	if err != nil {
		return fmt.Errorf("create %s %s/%s: %w", kind.Resource.Resource, namespace, name, err)
	}
	return nil
}

// deleteLoadNamespaces removes the namespaces of an earlier run and waits until they are gone.
func (r *Runner) deleteLoadNamespaces(ctx context.Context) error {
	list := func(ctx context.Context) ([]string, error) {
		var nsList *corev1.NamespaceList
		err := retryAPI(ctx, func(ctx context.Context) (err error) {
			nsList, err = r.kube.CoreV1().Namespaces().List(ctx, metav1.ListOptions{LabelSelector: workloads.TargetLabel + "=true"})
			return err
		})
		var names []string
		if nsList != nil {
			for _, ns := range nsList.Items {
				if workloads.IsLoadNamespace(ns.Name) {
					names = append(names, ns.Name)
				}
			}
		}
		return names, err
	}
	names, err := list(ctx)
	if err != nil {
		return fmt.Errorf("list load namespaces: %w", err)
	}
	if len(names) == 0 {
		return nil
	}
	r.log.Info("deleting the load of an earlier run", "namespaces", len(names))
	for _, name := range names {
		err := retryAPI(ctx, func(ctx context.Context) error {
			return ignoreNotFound(r.kube.CoreV1().Namespaces().Delete(ctx, name, metav1.DeleteOptions{}))
		})
		if err != nil {
			return fmt.Errorf("delete namespace %s: %w", name, err)
		}
	}
	return r.waitUntil(ctx, "the load namespaces of an earlier run to be deleted", func(ctx context.Context) bool {
		left, err := list(ctx)
		if err == nil {
			r.log.Info("  load namespaces left", "count", len(left))
		}
		return err == nil && len(left) == 0
	})
}

func (r *Runner) sync(ctx context.Context) error {
	r.phase(ctx, report.PhaseSync)
	err := r.waitUntil(ctx, fmt.Sprintf("all %d load Pods Running", r.plan.ExpectedPods), r.isLoadRunning)
	if err != nil {
		return err
	}
	r.mark(report.MarkPodsCreated)
	if err := r.waitUntil(ctx, "a correct exporter row for every load Pod", r.hasCorrectRows); err != nil {
		return err
	}
	r.mark(report.MarkRowsSynced)
	return nil
}

func (r *Runner) steady(ctx context.Context) error {
	r.phase(ctx, report.PhaseSteady)
	end := time.Now().Add(r.cfg.Phases.Steady.Duration)
	// The CPU profile covers the last minute of steady, inside the phase.
	const cpuWindow = time.Minute
	if r.cfg.Exporter.Pprof.Enabled && r.cfg.Phases.Steady.Duration > cpuWindow {
		if err := sleepUntil(ctx, end.Add(-cpuWindow)); err != nil {
			return err
		}
		r.cpuProfile(ctx, "steady", cpuWindow)
	}
	if err := sleepUntil(ctx, end); err != nil {
		return err
	}
	// The measurement ends here: the heap profile below forces a GC, which must
	// not count as steady memory or scrape time.
	r.mark(report.MarkSteadyEnd)
	r.snapshot(ctx, "steady")
	return nil
}

func (r *Runner) churn(ctx context.Context) error {
	churn := r.cfg.Phases.Churn
	if churn.Percent == 0 {
		return nil
	}
	r.phase(ctx, report.PhaseChurn)
	end := time.Now().Add(churn.Duration.Duration)
	// The CPU profile covers the first cycle: its deletes, creates and failed Pods.
	cpuDone := make(chan struct{})
	go func() {
		defer close(cpuDone)
		if d := min(churn.CPUProfile.Duration, churn.Duration.Duration); r.cfg.Exporter.Pprof.Enabled && d > 0 {
			r.cpuProfile(ctx, "churn", d)
		}
	}()
	cycle := 1
	for ; ; cycle++ {
		started := time.Now()
		if err := r.churnCycle(ctx, cycle); err != nil {
			return err
		}
		// Drain starts right after the last cycle's changes, not an interval later,
		// or the exporter has already caught up when the measurement begins.
		next := started.Add(churn.Interval.Duration)
		if !next.Before(end) {
			break
		}
		if err := sleepUntil(ctx, next); err != nil {
			return err
		}
	}
	r.rec.ChurnCycles = cycle
	r.phase(ctx, report.PhaseDrain)
	// Drained means the replacements exist too: every planned Pod Running, empty
	// queues, and a correct row for every live Pod.
	err := r.waitUntil(ctx, "all load Pods Running, empty exporter queues and correct rows", r.isExporterSettled)
	// The CPU profile joins after the drain mark: waiting for it before drain
	// starts would let the exporter catch up outside the measurement.
	<-cpuDone
	if err != nil {
		return err
	}
	r.mark(report.MarkDrained)
	return nil
}

// churnCycle replaces a random share of the roots under new names and fails a
// random share of the Running Pods.
func (r *Runner) churnCycle(ctx context.Context, cycle int) error {
	type root struct {
		kind      workloads.Kind
		namespace string
		name      string
	}
	var roots []root
	for _, kind := range workloads.Kinds {
		var list *unstructured.UnstructuredList
		err := retryAPI(ctx, func(ctx context.Context) (err error) {
			list, err = r.load.Resource(kind.Resource).Namespace("").List(ctx, metav1.ListOptions{
				LabelSelector: workloads.RootLabel + "=true", ResourceVersion: "0",
			})
			return err
		})
		if err != nil {
			return fmt.Errorf("list %s roots: %w", kind.Resource.Resource, err)
		}
		for _, obj := range list.Items {
			// JobSet and LWS copy the root label to their children; a root has no owner.
			if workloads.IsLoadNamespace(obj.GetNamespace()) && len(obj.GetOwnerReferences()) == 0 && obj.GetDeletionTimestamp() == nil {
				roots = append(roots, root{kind, obj.GetNamespace(), obj.GetName()})
			}
		}
	}
	if len(roots) == 0 {
		return errors.New("churn found no workload roots")
	}
	rand.Shuffle(len(roots), func(i, j int) { roots[i], roots[j] = roots[j], roots[i] })
	picked := roots[:max(1, len(roots)*r.cfg.Phases.Churn.Percent/100)]
	r.log.Info(fmt.Sprintf("  cycle %d: replace %d of %d roots", cycle, len(picked), len(roots)))

	var lines strings.Builder
	for _, rt := range picked {
		fmt.Fprintf(&lines, "%s %s/%s -> %s\n", rt.kind.Resource.Resource, rt.namespace, rt.name, workloads.ChurnName(rt.name, cycle))
	}
	churnDir := filepath.Join(r.dir, "churn")
	if err := os.MkdirAll(churnDir, 0o755); err == nil {
		_ = os.WriteFile(filepath.Join(churnDir, "cycle-"+strconv.Itoa(cycle)+".txt"), []byte(lines.String()), 0o644)
	}

	g, gctx := errgroup.WithContext(ctx)
	g.SetLimit(max(1, r.cfg.Create.Burst))
	background := metav1.DeletePropagationBackground
	for _, rt := range picked {
		g.Go(func() error {
			err := retryAPI(gctx, func(ctx context.Context) error {
				return ignoreNotFound(r.load.Resource(rt.kind.Resource).Namespace(rt.namespace).Delete(ctx, rt.name,
					metav1.DeleteOptions{PropagationPolicy: &background}))
			})
			if err != nil {
				return fmt.Errorf("delete %s %s/%s: %w", rt.kind.Resource.Resource, rt.namespace, rt.name, err)
			}
			return r.createRoot(gctx, rt.kind, rt.namespace, workloads.ChurnName(rt.name, cycle))
		})
	}
	if err := g.Wait(); err != nil {
		return err
	}
	return r.failPods(ctx, cycle)
}

// failPods annotates a share of the Running load Pods; the KWOK stage moves them
// to Failed and their controllers replace them.
func (r *Runner) failPods(ctx context.Context, cycle int) error {
	if r.cfg.Phases.Churn.FailPercent == 0 {
		return nil
	}
	// Per load namespace, so a cycle never lists the other Pods of the cluster.
	var running []types.NamespacedName
	for n := range r.cfg.Scale.Namespaces {
		ns := workloads.NamespaceName(n)
		var pods *corev1.PodList
		err := retryAPI(ctx, func(ctx context.Context) (err error) {
			pods, err = r.kube.CoreV1().Pods(ns).List(ctx, metav1.ListOptions{
				LabelSelector: "!" + workloads.RootLabel, FieldSelector: "status.phase=Running", ResourceVersion: "0",
			})
			return err
		})
		if err != nil {
			return fmt.Errorf("list Running Pods in %s: %w", ns, err)
		}
		for _, pod := range pods.Items {
			running = append(running, types.NamespacedName{Namespace: pod.Namespace, Name: pod.Name})
		}
	}
	rand.Shuffle(len(running), func(i, j int) { running[i], running[j] = running[j], running[i] })
	picked := running[:len(running)*r.cfg.Phases.Churn.FailPercent/100]
	r.log.Info(fmt.Sprintf("  cycle %d: fail %d Running Pods", cycle, len(picked)))
	patch := []byte(fmt.Sprintf(`{"metadata":{"annotations":{%q:"true"}}}`, workloads.FailAnnotation))
	g, gctx := errgroup.WithContext(ctx)
	g.SetLimit(max(1, r.cfg.Create.Burst))
	for _, pod := range picked {
		g.Go(func() error {
			// Churn replaces Pods while this runs, so some can be gone already.
			_, err := r.load.Resource(workloads.Pod.Resource).Namespace(pod.Namespace).Patch(gctx, pod.Name,
				types.MergePatchType, patch, metav1.PatchOptions{})
			if err != nil && !apierrors.IsNotFound(err) {
				r.log.Warn("  fail Pod", "pod", pod, "err", err)
			}
			return nil
		})
	}
	return g.Wait()
}

// recover restarts the exporter and waits until the new Pod has a row for every load Pod.
func (r *Runner) recover(ctx context.Context) error {
	r.phase(ctx, report.PhaseRecover)
	deployments := r.kube.AppsV1().Deployments(r.cfg.Exporter.Namespace)
	patch := []byte(fmt.Sprintf(`{"spec":{"template":{"metadata":{"annotations":{%q:%q}}}}}`,
		restartedAt, time.Now().Format(time.RFC3339)))
	err := retryAPI(ctx, func(ctx context.Context) error {
		_, err := deployments.Patch(ctx, r.cfg.Exporter.Name, types.StrategicMergePatchType, patch, metav1.PatchOptions{})
		return err
	})
	if err != nil {
		return fmt.Errorf("restart the exporter: %w", err)
	}
	err = r.waitUntil(ctx, "the exporter rollout", func(ctx context.Context) bool {
		d, err := deployments.Get(ctx, r.cfg.Exporter.Name, metav1.GetOptions{})
		return err == nil && isRolledOut(d)
	})
	if err != nil {
		return err
	}
	r.mark(report.MarkExporterReady)
	pod, err := newestPod(ctx, r.kube, r.cfg.Exporter)
	if err != nil {
		return err
	}
	err = r.waitUntil(ctx, "correct rows from the new exporter Pod", func(ctx context.Context) bool {
		return r.hasCorrectRowsFrom(ctx, pod)
	})
	if err != nil {
		return err
	}
	r.mark(report.MarkRecovered)
	return nil
}

func isRolledOut(d *appsv1.Deployment) bool {
	want := int32(1)
	if d.Spec.Replicas != nil {
		want = *d.Spec.Replicas
	}
	s := d.Status
	return s.ObservedGeneration >= d.Generation && s.UpdatedReplicas == want && s.Replicas == want && s.AvailableReplicas == want
}

// isLoadRunning reports whether every planned load Pod is Running. Only Pods of
// a live workload root count: after churn, the Pods of a deleted root keep
// Running until the garbage collector removes them, and must not stand in for
// the replacements. Failed Pods do not count either.
func (r *Runner) isLoadRunning(ctx context.Context) bool {
	view, err := r.observeLoad(ctx)
	if err != nil {
		r.log.Warn("  list the load", "err", err)
		return false
	}
	return r.isViewRunning(ctx, view)
}

func (r *Runner) isViewRunning(ctx context.Context, view loadView) bool {
	running, err := r.runningPods(ctx)
	if err != nil {
		r.log.Warn("  list Running Pods", "err", err)
		return false
	}
	live := countLive(running, view.expected)
	r.log.Info("  load Pods Running", "running", live, "planned", r.plan.ExpectedPods)
	return live >= r.plan.ExpectedPods
}

// runningPods lists the UIDs of the Running load Pods, per load namespace.
func (r *Runner) runningPods(ctx context.Context) ([]string, error) {
	var uids []string
	for n := range r.cfg.Scale.Namespaces {
		var pods *metav1.PartialObjectMetadataList
		err := retryAPI(ctx, func(ctx context.Context) (err error) {
			pods, err = r.meta.Resource(workloads.Pod.Resource).Namespace(workloads.NamespaceName(n)).List(ctx,
				metav1.ListOptions{FieldSelector: "status.phase=Running", ResourceVersion: "0"})
			return err
		})
		if err != nil {
			return nil, err
		}
		for _, pod := range pods.Items {
			uids = append(uids, string(pod.UID))
		}
	}
	return uids, nil
}

// hasCorrectRows reports whether the newest exporter Pod has a correct row for
// every live load Pod; see checkRows.
func (r *Runner) hasCorrectRows(ctx context.Context) bool {
	pod, err := newestPod(ctx, r.kube, r.cfg.Exporter)
	if err != nil {
		r.log.Warn("  find the exporter Pod", "err", err)
		return false
	}
	return r.hasCorrectRowsFrom(ctx, pod)
}

func (r *Runner) hasCorrectRowsFrom(ctx context.Context, exporterPod string) bool {
	view, err := r.observeLoad(ctx)
	if err != nil {
		r.log.Warn("  list the load", "err", err)
		return false
	}
	return r.hasViewCorrectRows(ctx, view, exporterPod)
}

func (r *Runner) hasViewCorrectRows(ctx context.Context, view loadView, exporterPod string) bool {
	c, err := r.checkRows(ctx, view, exporterPod)
	if err != nil {
		r.log.Warn("  check the exporter rows", "err", err)
		return false
	}
	r.log.Info("  exporter rows", "pods", c.Pods, "rows", c.Rows, "missing", c.Missing, "stale", c.Stale,
		"wrongWorkload", c.WrongWorkload, "invalid", c.Invalid, "duplicate", c.Duplicate)
	return c.isClean()
}

// isExporterScraped reports whether the last scrape of the newest exporter Pod succeeded.
func (r *Runner) isExporterScraped(ctx context.Context) bool {
	pod, err := newestPod(ctx, r.kube, r.cfg.Exporter)
	if err != nil {
		r.log.Warn("  find the exporter Pod", "err", err)
		return false
	}
	up, err := r.value(ctx, fmt.Sprintf(`max(up{job=%q,pod=%q})`, r.cfg.Exporter.Name, pod))
	if err == nil && up != 1 {
		r.log.Info("  waiting for the first scrape of the exporter", "pod", pod)
	}
	return err == nil && up == 1
}

// isQueueEmpty reports whether the workqueues of one exporter Pod are scraped and empty.
func (r *Runner) isQueueEmpty(ctx context.Context, exporterPod string) bool {
	selector := fmt.Sprintf(`job=%q,pod=%q`, r.cfg.Exporter.Name, exporterPod)
	series, err1 := r.value(ctx, "count(workqueue_depth{"+selector+"})")
	depth, err2 := r.value(ctx, "sum(workqueue_depth{"+selector+"})")
	return errors.Join(err1, err2) == nil && series > 0 && depth == 0
}

// isExporterSettled reports whether every planned load Pod is Running and the
// newest exporter Pod is scraped, has empty queues and has a correct row for
// every live load Pod. Series of a Pod replaced moments ago can still be in
// Prometheus, so every check names the current Pod.
func (r *Runner) isExporterSettled(ctx context.Context) bool {
	// One look at the load for both checks, so they judge the same Pods.
	view, err := r.observeLoad(ctx)
	if err != nil {
		r.log.Warn("  list the load", "err", err)
		return false
	}
	if !r.isViewRunning(ctx, view) {
		return false
	}
	pod, err := newestPod(ctx, r.kube, r.cfg.Exporter)
	return err == nil && r.isQueueEmpty(ctx, pod) && r.hasViewCorrectRows(ctx, view, pod)
}

// value is the first value of an instant query now, or 0 when it has no result.
func (r *Runner) value(ctx context.Context, query string) (float64, error) {
	vec, err := r.prom.Query(ctx, query, time.Now())
	if err != nil || len(vec) == 0 {
		return 0, err
	}
	return float64(vec[0].Value), nil
}

// waitUntil polls cond every 15s until it holds or phases.timeout passes.
func (r *Runner) waitUntil(ctx context.Context, what string, cond func(context.Context) bool) error {
	err := wait.PollUntilContextTimeout(ctx, pollInterval, r.cfg.Phases.Timeout.Duration, true,
		func(ctx context.Context) (bool, error) { return cond(ctx), nil })
	if err != nil {
		return fmt.Errorf("waiting for %s: %w", what, err)
	}
	return nil
}

// snapshot saves heap, allocs and goroutine profiles and records the live heap.
// A failed capture is logged, never fatal.
func (r *Runner) snapshot(ctx context.Context, label string) {
	if !r.cfg.Exporter.Pprof.Enabled {
		return
	}
	live, err := r.profiler.Snapshot(ctx, label)
	if err != nil {
		r.log.Warn("  pprof snapshot incomplete (ignored)", "label", label, "err", err)
	}
	// The heap reading is valid even when an allocs or goroutine capture failed.
	if live > 0 {
		r.rec.LiveHeap[label] = live
		r.save()
		r.log.Info("  pprof: saved profiles", "label", label, "liveHeap", live)
	}
}

func (r *Runner) cpuProfile(ctx context.Context, label string, d time.Duration) {
	if err := r.profiler.CPU(ctx, label, d); err != nil {
		r.log.Warn("  pprof CPU profile failed (ignored)", "label", label, "err", err)
		return
	}
	r.log.Info("  pprof: saved CPU profile", "label", label, "duration", d)
}

func sleepUntil(ctx context.Context, t time.Time) error {
	timer := time.NewTimer(time.Until(t))
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// retryAPI retries a call up to 5 times on errors a busy API server returns
// transiently, such as a TLS handshake timeout or a 429: one failed call must not
// end a run that took half an hour to reach.
func retryAPI(ctx context.Context, call func(context.Context) error) error {
	return retry.OnError(apiBackoff, func(err error) bool {
		if ctx.Err() != nil {
			return false
		}
		var status apierrors.APIStatus
		if errors.As(err, &status) {
			code := status.Status().Code
			return code == 429 || code >= 500
		}
		return true
	}, func() error { return call(ctx) })
}

func ignoreNotFound(err error) error {
	if apierrors.IsNotFound(err) {
		return nil
	}
	return err
}
