// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package controller

import (
	"testing"

	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func TestTrackedQueueCountsAnItemUntilAWorkerFinishesItsLastAdd(t *testing.T) {
	tracker := &workTracker{}
	queue := newTrackedQueue(newQueue[string]("tracked-adds"), tracker)
	queue.Add("a")
	queue.Add("a")
	queue.Add("b")
	require.Equal(t, 2, tracker.outstanding)

	item, _ := queue.Get()
	require.Equal(t, "a", item)
	// Added again while a worker holds it, so the queue hands it out again.
	queue.Add("a")
	queue.Done("a")
	require.Equal(t, 2, tracker.outstanding)

	for range 2 {
		item, _ := queue.Get()
		queue.Done(item)
	}
	require.Zero(t, tracker.outstanding)
	require.Equal(t, uint64(1), tracker.drains)
	require.Zero(t, queue.Len())
}

func TestTrackedQueueDoesNotWaitForRetries(t *testing.T) {
	tracker := &workTracker{}
	queue := newTrackedQueue(newQueue[string]("tracked-retries"), tracker)
	queue.Add("a")
	item, _ := queue.Get()
	queue.AddRateLimited(item)
	queue.Done(item)
	require.Zero(t, tracker.outstanding, "the failed attempt published its result")

	retried, _ := queue.Get()
	queue.Done(retried)
	require.Zero(t, tracker.outstanding)
}

func TestWorkTrackerCatchesUpOnADrainAfterReady(t *testing.T) {
	tracker := &workTracker{}
	queue := newTrackedQueue(newQueue[string]("tracked-ready"), tracker)
	finish := func() {
		item, _ := queue.Get()
		queue.Done(item)
	}

	queue.Add("before-ready")
	require.False(t, tracker.isCaughtUp(false))
	finish()
	queue.Add("snapshot")
	require.False(t, tracker.isCaughtUp(true), "a drain before ready does not count")
	require.False(t, tracker.isCaughtUp(true))

	finish()
	// New work arrives before the next check, as it does on a busy cluster.
	queue.Add("later")
	require.True(t, tracker.isCaughtUp(true), "the snapshot drained after ready")
	require.True(t, tracker.isCaughtUp(false), "once caught up, it stays caught up")
}

func TestWorkTrackerWaitsForADrainAfterReadyReturns(t *testing.T) {
	tracker := &workTracker{}
	queue := newTrackedQueue(newQueue[string]("tracked-unready"), tracker)
	finish := func() {
		item, _ := queue.Get()
		queue.Done(item)
	}
	queue.Add("a")
	require.False(t, tracker.isCaughtUp(true))
	// A watch fails, and its work drains before it is ready again.
	require.False(t, tracker.isCaughtUp(false))
	finish()
	queue.Add("relisted")
	require.False(t, tracker.isCaughtUp(true), "a drain while not ready does not count")
	finish()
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
