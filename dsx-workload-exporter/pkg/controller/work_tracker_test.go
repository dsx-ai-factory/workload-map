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

// event queues the item as a watch event does.
func (w work[T]) event(item T) {
	w.queue.tracker.setQueueingTraffic(true)
	defer w.queue.tracker.setQueueingTraffic(false)
	w.queue.Add(item)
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

func TestWorkTrackerWaitsForTheRootThatTheSecondGenerationQueues(t *testing.T) {
	tracker := &workTracker{}
	pods, roots := newWork[string](tracker, "tracked-late-pods"), newWork[string](tracker, "tracked-late-roots")
	pods.queue.Add("pod")
	require.False(t, tracker.isCaughtUp(true))

	// The Pod's owner is missing. It arrives while a worker holds the Pod, so
	// the Pod is in the second generation.
	pods.take(t, "pod")
	pods.event("pod")
	pods.queue.Done("pod")
	require.False(t, tracker.isCaughtUp(true))

	pods.take(t, "pod")
	roots.queue.Add("root")
	pods.queue.Done("pod")
	require.False(t, tracker.isCaughtUp(true), "the root the Pod queued is not published yet")

	roots.finish(t, "root")
	require.True(t, tracker.isCaughtUp(true))
}

func TestWorkTrackerWaitsForAnItemThatBarrierWorkQueuesWhileItsWorkerRuns(t *testing.T) {
	tracker := &workTracker{}
	pods, roots := newWork[string](tracker, "tracked-rerun-pods"), newWork[string](tracker, "tracked-rerun-roots")
	pods.queue.Add("pod")
	roots.queue.Add("root")
	require.False(t, tracker.isCaughtUp(true))
	// Events change both while their workers run, so both are in the second
	// generation.
	pods.take(t, "pod")
	pods.event("pod")
	pods.queue.Done("pod")
	roots.take(t, "root")
	roots.event("root")
	roots.queue.Done("root")
	require.False(t, tracker.isCaughtUp(true))

	// The root's worker reads the root's members before the Pod joins them.
	roots.take(t, "root")
	pods.take(t, "pod")
	roots.queue.Add("root")
	pods.queue.Done("pod")
	roots.queue.Done("root")
	require.False(t, tracker.isCaughtUp(true), "the root's worker missed the Pod")

	roots.finish(t, "root")
	require.True(t, tracker.isCaughtUp(true))
}

func TestWorkTrackerDoesNotWaitForTrafficThatArrivesDuringBarrierWork(t *testing.T) {
	tracker := &workTracker{}
	pods := newWork[string](tracker, "tracked-traffic")
	pods.queue.Add("a")
	require.False(t, tracker.isCaughtUp(true))
	pods.take(t, "a")
	pods.event("b")
	pods.queue.Done("a")
	require.False(t, tracker.isCaughtUp(true), "b arrived before the second generation started")

	pods.take(t, "b")
	pods.event("c")
	pods.queue.Done("b")
	require.Equal(t, 1, pods.queue.Len(), "c is still queued")
	require.True(t, tracker.isCaughtUp(true), "c arrived after the second generation started")
}

func TestWorkTrackerDoesNotWaitForWorkThatNewerItemsQueue(t *testing.T) {
	tracker := &workTracker{}
	pods, roots := newWork[string](tracker, "tracked-newer-pods"), newWork[string](tracker, "tracked-newer-roots")
	roots.queue.Add("root")
	require.False(t, tracker.isCaughtUp(true))
	roots.take(t, "root")
	roots.event("root")
	roots.queue.Done("root")
	require.False(t, tracker.isCaughtUp(true), "the root is in the second generation")

	// While no worker holds a barrier item, the worker of a newer Pod queues
	// more work.
	pods.event("newer")
	pods.take(t, "newer")
	pods.queue.Add("queued")
	pods.queue.Done("newer")
	roots.finish(t, "root")
	require.True(t, tracker.isCaughtUp(true), "only newer work queued the item")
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
		pods.event("a")
		pods.take(t, "b")
		pods.event("b")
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
	pods.event("a")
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

func TestRunWorkerKeepsOnlySettlingAttemptsOutstanding(t *testing.T) {
	for _, tc := range []struct {
		name                  string
		err                   error
		isCaughtUpDuringRetry bool
	}{
		{name: "worker-stale", err: fmt.Errorf("%w: the root changed", discovery.ErrStale)},
		{name: "worker-pending", err: fmt.Errorf("%w: the owner's watch has not listed", discovery.ErrPending)},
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
	pods.event("relisted")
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

func TestRuntimeWaitsForTheRootThatAPodQueuesOnceItsMissingOwnerArrives(t *testing.T) {
	r := newRootLifetimeRuntime(t, Config{})
	r.state.start(t.Context())
	root := rootLifetimeObject(lifetimeDeploymentGVK, "ns", "root", "root")
	pod := rootLifetimeObject(podGVK, "ns", "pod", "pod")
	pod.SetOwnerReferences([]metav1.OwnerReference{*metav1.NewControllerRef(root, lifetimeDeploymentGVK)})
	rootWatch := rootLifetimeWatch(t, r, lifetimeDeploymentGVK, "", true)
	podWatch := rootLifetimeWatch(t, r, podGVK, "", true)
	require.NoError(t, (&reflectorStore{controller: r.state, watch: rootWatch}).Replace([]any{}, "1"))
	drainOnce(t, r)
	require.NoError(t, (&reflectorStore{controller: r.state, watch: podWatch}).Replace([]any{pod}, "1"))
	require.True(t, r.Ready())
	require.False(t, r.IsCaughtUp())

	// The Pod's owner is missing, so the Pod waits for it. The owner arrives
	// while the worker still holds the Pod.
	key, _ := r.state.podQueue.Get()
	require.Equal(t, pod.GetUID(), key.UID)
	require.ErrorIs(t, r.handlePodInput(t.Context(), key), discovery.ErrUnresolvedOwner)
	require.Contains(t, r.state.waitingOn, ownerWaiter{key: key})
	require.NoError(t, (&reflectorStore{controller: r.state, watch: rootWatch}).Add(root))
	r.state.podQueue.Done(key)

	for attempts := 0; r.state.podQueue.Len()+r.state.workloadQueue.Len() > 0; attempts++ {
		require.Less(t, attempts, 100, "queues did not settle")
		if r.state.podQueue.Len() > 0 {
			key, _ := r.state.podQueue.Get()
			require.NoError(t, r.handlePodInput(t.Context(), key))
			r.state.podQueue.Done(key)
		} else {
			key, _ := r.state.workloadQueue.Get()
			require.NoError(t, r.handleWorkloadInput(t.Context(), key))
			r.state.workloadQueue.Done(key)
		}
		if r.IsCaughtUp() {
			require.NotNil(t, r.state.deps.Publications.Workload(root.GetUID()), "caught up before the root was published")
		}
	}
	require.Empty(t, r.state.deps.Publications.Pod(pod.GetUID()).Error)
	require.True(t, r.IsCaughtUp())
}

func TestRuntimeWaitsForAPodWhoseOwnerWatchHasNotListed(t *testing.T) {
	r := newRootLifetimeRuntime(t, Config{})
	r.state.start(t.Context())
	root := rootLifetimeObject(lifetimeDeploymentGVK, "ns", "root", "root")
	pod := rootLifetimeObject(podGVK, "ns", "pod", "pod")
	pod.SetOwnerReferences([]metav1.OwnerReference{*metav1.NewControllerRef(root, lifetimeDeploymentGVK)})
	// Discovery started the owner's watch, which has not listed yet.
	rootWatch := rootLifetimeWatch(t, r, lifetimeDeploymentGVK, "", true)
	rootWatch.ready = false
	r.state.sources[rootWatch.key] = cacheSource{gvk: lifetimeDeploymentGVK, hasFullObject: true}
	podWatch := rootLifetimeWatch(t, r, podGVK, "", true)
	require.NoError(t, (&reflectorStore{controller: r.state, watch: podWatch}).Replace([]any{pod}, "1"))
	require.True(t, r.Ready(), "the owner kind is not a required watch")
	require.False(t, r.IsCaughtUp())

	r.state.wg.Go(func() { runWorker(t.Context(), r.state.podQueue, r.handlePodInput) })
	r.state.wg.Go(func() { runWorker(t.Context(), r.state.workloadQueue, r.handleWorkloadInput) })
	require.Eventually(t, func() bool { return r.state.deps.Publications.Pod(pod.GetUID()) != nil }, 5*time.Second, time.Millisecond)
	require.False(t, r.IsCaughtUp(), "the Pod waits for its owner's watch")

	require.NoError(t, (&reflectorStore{controller: r.state, watch: rootWatch}).Replace([]any{root}, "1"))
	require.Eventually(t, r.IsCaughtUp, 5*time.Second, time.Millisecond)
	require.Empty(t, r.state.deps.Publications.Pod(pod.GetUID()).Error)
	require.NotNil(t, r.state.deps.Publications.Workload(root.GetUID()))
}

func TestRuntimeWatchEventsDuringStartupWorkDoNotJoinItsBarrier(t *testing.T) {
	r := newRootLifetimeRuntime(t, Config{})
	r.state.start(t.Context())
	pod := rootLifetimeObject(podGVK, "ns", "pod", "pod")
	newer := rootLifetimeObject(podGVK, "ns", "newer", "newer")
	podWatch := rootLifetimeWatch(t, r, podGVK, "", true)
	require.NoError(t, (&reflectorStore{controller: r.state, watch: podWatch}).Replace([]any{pod}, "1"))
	require.False(t, r.IsCaughtUp())
	queue, ok := r.state.podQueue.(*trackedQueue[objectJobKey])
	require.True(t, ok)

	key, _ := r.state.podQueue.Get()
	defer r.state.podQueue.Done(key)
	require.NoError(t, (&reflectorStore{controller: r.state, watch: podWatch}).Add(newer))
	require.NotContains(t, queue.barrier, objectJobFor(refOf(newer)), "a watch event is traffic")
	relisted := rootLifetimeObject(podGVK, "ns", "relisted", "relisted")
	require.NoError(t, (&reflectorStore{controller: r.state, watch: podWatch}).Replace([]any{pod, newer, relisted}, "2"))
	require.NotContains(t, queue.barrier, objectJobFor(refOf(relisted)), "a relist is traffic")
	// A worker that rescans the namespace queues the same Pod.
	require.NoError(t, r.state.requeueScope("ns"))
	require.Contains(t, queue.barrier, objectJobFor(refOf(newer)), "work a worker queues joins the barrier")
}
