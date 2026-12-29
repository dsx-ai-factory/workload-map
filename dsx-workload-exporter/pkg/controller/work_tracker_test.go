// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package controller

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/discovery"
)

// work drives one tracked queue as its worker would.
type work[T comparable] struct{ queue *trackedQueue[T] }

func (w work[T]) take(t *testing.T, want T) {
	t.Helper()
	item, shutdown := w.queue.Get()
	require.False(t, shutdown)
	require.Equal(t, want, item)
}

func (w work[T]) finish(t *testing.T, want T) {
	t.Helper()
	w.take(t, want)
	w.queue.Done(want)
}

func newWork[T comparable](tracker *workTracker, name string) work[T] {
	return work[T]{queue: newTrackedQueue(newQueue[T](name), tracker)}
}

func TestWorkTrackerIsCaughtUpAtOnceWithoutWork(t *testing.T) {
	tracker := &workTracker{}
	newWork[string](tracker, "tracked-idle")
	require.True(t, tracker.isCaughtUp(true))
}

func TestWorkTrackerWaitsForTheRootsTheStartupWorkQueues(t *testing.T) {
	tracker := &workTracker{}
	pods, roots := newWork[string](tracker, "tracked-pods"), newWork[string](tracker, "tracked-roots")
	pods.queue.Add("pod")
	require.False(t, tracker.isCaughtUp(true))

	pods.take(t, "pod")
	// The Pod's worker queues its root.
	roots.queue.Add("root")
	pods.queue.Done("pod")
	require.False(t, tracker.isCaughtUp(true), "the root the Pod queued is not published yet")

	roots.finish(t, "root")
	require.True(t, tracker.isCaughtUp(true))
	require.True(t, tracker.isCaughtUp(false), "once caught up, it stays caught up")
}

func TestWorkTrackerCatchesUpWhileWatchTrafficKeepsWorkOutstanding(t *testing.T) {
	tracker := &workTracker{}
	pods := newWork[string](tracker, "tracked-busy")
	pods.queue.Add("a")
	pods.queue.Add("b")
	require.False(t, tracker.isCaughtUp(true))

	// Each startup item is finished once, while events add every item again,
	// some of them while a worker holds the item. The queue never empties.
	for range startupGenerations {
		pods.finish(t, "a")
		pods.queue.Add("a")
		pods.take(t, "b")
		pods.queue.Add("b")
		pods.queue.Done("b")
	}
	require.NotZero(t, pods.queue.Len(), "work is still outstanding")
	require.True(t, tracker.isCaughtUp(true), "the startup work is published")
}

func TestWorkTrackerWaitsForAnItemAddedAgainBeforeTheBarrier(t *testing.T) {
	tracker := &workTracker{}
	pods := newWork[string](tracker, "tracked-held")
	pods.queue.Add("a")
	pods.take(t, "a")
	// An event changes the object after the worker read it.
	pods.queue.Add("a")
	require.False(t, tracker.isCaughtUp(true))
	pods.queue.Done("a")
	require.False(t, tracker.isCaughtUp(true), "the worker read the object before the change")

	pods.finish(t, "a")
	require.True(t, tracker.isCaughtUp(true))
}

func TestWorkTrackerDoesNotWaitForRetries(t *testing.T) {
	tracker := &workTracker{}
	pods := newWork[string](tracker, "tracked-retries")
	pods.queue.Add("a")
	require.False(t, tracker.isCaughtUp(true))
	pods.take(t, "a")
	pods.queue.AddRateLimited("a")
	pods.queue.Done("a")
	require.True(t, tracker.isCaughtUp(true), "the failed attempt published its result")
}

func TestWorkTrackerWaitsForTheRetryOfAnItemKeptOutstanding(t *testing.T) {
	tracker := &workTracker{}
	pods := newWork[string](tracker, "tracked-kept")
	pods.queue.Add("a")
	require.False(t, tracker.isCaughtUp(true))
	pods.take(t, "a")
	pods.queue.keepOutstanding("a")
	pods.queue.AddRateLimited("a")
	pods.queue.Done("a")
	require.False(t, tracker.isCaughtUp(true), "the attempt published nothing")

	pods.finish(t, "a")
	require.True(t, tracker.isCaughtUp(true))
}

func TestRunWorkerKeepsOnlyStaleAttemptsOutstanding(t *testing.T) {
	for _, tc := range []struct {
		name                  string
		err                   error
		isCaughtUpDuringRetry bool
	}{
		{name: "worker-stale", err: fmt.Errorf("%w: the root changed", discovery.ErrStale)},
		{name: "worker-failed", err: discovery.ErrUnavailable, isCaughtUpDuringRetry: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tracker := &workTracker{}
			queue := newTrackedQueue(newQueue[string](tc.name), tracker)
			queue.Add("pod")
			require.False(t, tracker.isCaughtUp(true))

			retrying, release, stopped := make(chan struct{}), make(chan struct{}), make(chan struct{})
			attempts := 0
			go func() {
				defer close(stopped)
				runWorker(t.Context(), queue, func(context.Context, string) error {
					attempts++
					if attempts == 1 {
						return tc.err
					}
					close(retrying)
					<-release
					return nil
				})
			}()
			select {
			case <-retrying:
			case <-time.After(5 * time.Second):
				t.Fatal("the worker did not retry")
			}
			require.Equal(t, tc.isCaughtUpDuringRetry, tracker.isCaughtUp(true))

			close(release)
			require.Eventually(t, func() bool { return tracker.isCaughtUp(true) }, 5*time.Second, time.Millisecond)
			queue.ShutDown()
			<-stopped
		})
	}
}

func TestWorkTrackerStartsOverWhenNotReady(t *testing.T) {
	tracker := &workTracker{}
	pods := newWork[string](tracker, "tracked-unready")
	pods.queue.Add("a")
	require.False(t, tracker.isCaughtUp(true))
	// A watch fails, the earlier work drains, and the watch lists again.
	require.False(t, tracker.isCaughtUp(false))
	pods.finish(t, "a")
	pods.queue.Add("relisted")
	require.False(t, tracker.isCaughtUp(true), "the relisted work is still outstanding")

	pods.finish(t, "relisted")
	require.True(t, tracker.isCaughtUp(true))
}

func TestRuntimeIsCaughtUpOnceItPublishesWhatItsWatchesDelivered(t *testing.T) {
	r := newRootLifetimeRuntime(t, Config{})
	r.state.start(t.Context())
	root := rootLifetimeObject(lifetimeDeploymentGVK, "ns", "root", "root")
	pod := rootLifetimeObject(podGVK, "ns", "pod", "pod")
	pod.SetOwnerReferences([]metav1.OwnerReference{*metav1.NewControllerRef(root, lifetimeDeploymentGVK)})
	rootWatch := rootLifetimeWatch(t, r, lifetimeDeploymentGVK, "", true)
	podWatch := rootLifetimeWatch(t, r, podGVK, "", true)
	require.NoError(t, (&reflectorStore{controller: r.state, watch: rootWatch}).Replace([]any{root}, "1"))
	require.NoError(t, (&reflectorStore{controller: r.state, watch: podWatch}).Replace([]any{pod}, "1"))

	require.True(t, r.Ready(), "both watches delivered their snapshots")
	require.False(t, r.IsCaughtUp(), "the snapshots' work is still queued")
	require.Nil(t, r.state.deps.Publications.Pod(pod.GetUID()))

	drainRootLifetimeQueues(t, r)
	require.NotNil(t, r.state.deps.Publications.Pod(pod.GetUID()))
	require.NotNil(t, r.state.deps.Publications.Workload(root.GetUID()))
	require.True(t, r.IsCaughtUp())
}
