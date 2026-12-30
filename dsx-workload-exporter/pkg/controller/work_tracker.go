// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package controller

import (
	"maps"
	"sync"

	"k8s.io/client-go/util/workqueue"
)

// startupGenerations is how many generations of work the runtime finishes
// before it is caught up. The first is the work outstanding when the runtime
// becomes ready. The second is the work outstanding when the first is
// finished, which includes what watch events queued during the first.
const startupGenerations = 2

// workTracker follows the Pod and workload work across both queues, so the
// runtime can tell when the work its watches delivered has been published.
// Work that barrier work queues, such as the root job of a Pod, joins that
// barrier. Work that watch events queue after a barrier is set does not, so
// steady watch traffic cannot keep the runtime from catching up.
type workTracker struct {
	mu     sync.Mutex
	queues []barrierQueue
	// generation is zero until ready is seen, then the generation whose
	// barrier is outstanding.
	generation int
	// left counts the barrier items that no worker has finished yet.
	left     int
	caughtUp bool
	// isQueueingTraffic is true while a watch event or a source sync queues
	// work.
	isQueueingTraffic bool
}

// barrierQueue is a trackedQueue seen by its workTracker, whose lock the caller
// holds.
type barrierQueue interface {
	// setBarrier makes the outstanding items the barrier and returns how many
	// there are.
	setBarrier() int
	clearBarrier()
	// isRunningBarrierWork reports whether a worker holds a barrier item.
	isRunningBarrierWork() bool
}

// trackedQueue counts each item's Adds until a worker finishes them, and
// tells its workTracker when a worker finishes a barrier item. A retry that
// AddRateLimited schedules after a failed attempt is not counted, unless the
// worker kept the item outstanding.
type trackedQueue[T comparable] struct {
	workqueue.TypedRateLimitingInterface[T]
	tracker *workTracker
	// added counts each item's Adds since a worker last finished it, and taken
	// holds that count when a worker took the item.
	added map[T]uint64
	taken map[T]uint64
	// barrier holds each barrier item's count of Adds when the barrier was
	// set. A worker that took the item with at least that count finishes it.
	barrier map[T]uint64
}

func newTrackedQueue[T comparable](queue workqueue.TypedRateLimitingInterface[T], tracker *workTracker) *trackedQueue[T] {
	q := &trackedQueue[T]{TypedRateLimitingInterface: queue, tracker: tracker, added: map[T]uint64{}, taken: map[T]uint64{}}
	tracker.mu.Lock()
	tracker.queues = append(tracker.queues, q)
	tracker.mu.Unlock()
	return q
}

// isCaughtUp reports whether the startup generations of work are finished,
// with ready read just before the call. A call that finds ready false starts
// over. Once true, it stays true.
func (t *workTracker) isCaughtUp(ready bool) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	switch {
	case t.caughtUp:
	case !ready:
		t.generation, t.left = 0, 0
		for _, q := range t.queues {
			q.clearBarrier()
		}
	case t.generation == 0:
		t.generation = 1
		t.setBarrier()
		t.advance()
	}
	return t.caughtUp
}

// setBarrier requires the caller to hold mu.
func (t *workTracker) setBarrier() {
	t.left = 0
	for _, q := range t.queues {
		t.left += q.setBarrier()
	}
}

// advance moves past each finished generation. It requires the caller to hold
// mu.
func (t *workTracker) advance() {
	for t.generation > 0 && !t.caughtUp && t.left == 0 {
		if t.generation == startupGenerations {
			t.caughtUp = true
			return
		}
		t.generation++
		t.setBarrier()
	}
}

func (q *trackedQueue[T]) setBarrier() int {
	q.barrier = maps.Clone(q.added)
	return len(q.barrier)
}

func (q *trackedQueue[T]) clearBarrier() { q.barrier = nil }

func (q *trackedQueue[T]) isRunningBarrierWork() bool {
	for item := range q.taken {
		if _, ok := q.barrier[item]; ok {
			return true
		}
	}
	return false
}

// isRunningBarrierWork requires the caller to hold mu.
func (t *workTracker) isRunningBarrierWork() bool {
	for _, q := range t.queues {
		if q.isRunningBarrierWork() {
			return true
		}
	}
	return false
}

// setQueueingTraffic marks the work queued until the next call as traffic,
// which joins no barrier. The caller holds stateMu in write mode, as every
// worker does when it queues work, so no worker queues work in between.
func (t *workTracker) setQueueingTraffic(isQueueingTraffic bool) {
	t.mu.Lock()
	t.isQueueingTraffic = isQueueingTraffic
	t.mu.Unlock()
}

// Add counts the item. Work queued while a worker holds a barrier item joins
// that barrier, and the next worker that takes the item finishes it. Traffic
// does not join. The tracker cannot tell which worker queued the item, so work
// that a worker on later items queues at that time joins too. That only delays
// catching up.
func (q *trackedQueue[T]) Add(item T) {
	q.tracker.mu.Lock()
	q.added[item]++
	isBarrierWork := q.barrier != nil && !q.tracker.caughtUp && !q.tracker.isQueueingTraffic && q.tracker.isRunningBarrierWork()
	if isBarrierWork {
		if _, ok := q.barrier[item]; !ok {
			q.tracker.left++
		}
		q.barrier[item] = q.added[item]
	}
	q.tracker.mu.Unlock()
	q.TypedRateLimitingInterface.Add(item)
}

func (q *trackedQueue[T]) Get() (T, bool) {
	item, shutdown := q.TypedRateLimitingInterface.Get()
	if !shutdown {
		q.tracker.mu.Lock()
		q.taken[item] = q.added[item]
		q.tracker.mu.Unlock()
	}
	return item, shutdown
}

// keepOutstanding makes Done leave the item a worker holds outstanding, as if
// the worker had not taken it. The next attempt that takes the item can
// finish it.
func (q *trackedQueue[T]) keepOutstanding(item T) {
	q.tracker.mu.Lock()
	delete(q.taken, item)
	q.tracker.mu.Unlock()
}

// Done finishes the item unless it was added again while a worker held it: the
// queue then hands it out again. It finishes the item's barrier entry either
// way, once the worker took the item after the Adds the barrier counted.
func (q *trackedQueue[T]) Done(item T) {
	q.tracker.mu.Lock()
	taken := q.taken[item]
	delete(q.taken, item)
	if added := q.added[item]; added != 0 && added == taken {
		delete(q.added, item)
	}
	if want, ok := q.barrier[item]; ok && taken >= want {
		delete(q.barrier, item)
		q.tracker.left--
		q.tracker.advance()
	}
	q.tracker.mu.Unlock()
	q.TypedRateLimitingInterface.Done(item)
}
