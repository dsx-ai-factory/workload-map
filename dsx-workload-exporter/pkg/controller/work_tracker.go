// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package controller

import (
	"sync"

	"k8s.io/client-go/util/workqueue"
)

// workTracker counts the Pod and workload work that is queued or in progress,
// across both queues, so the runtime can tell when the work its watches
// delivered has been published.
type workTracker struct {
	mu          sync.Mutex
	outstanding int
	// drains counts the moments outstanding fell to zero.
	drains uint64
	// readyDrains is drains when ready was last seen true, after it was false.
	readyDrains uint64
	wasReady    bool
	caughtUp    bool
}

// trackedQueue counts each item added with Add until a worker finishes it.
// A retry that AddRateLimited schedules after a failed attempt is not counted:
// the attempt already published its result.
type trackedQueue[T comparable] struct {
	workqueue.TypedRateLimitingInterface[T]
	tracker *workTracker
	// added counts each item's Adds since a worker last finished it, and taken
	// holds that count when a worker took the item.
	added map[T]uint64
	taken map[T]uint64
}

func newTrackedQueue[T comparable](queue workqueue.TypedRateLimitingInterface[T], tracker *workTracker) *trackedQueue[T] {
	return &trackedQueue[T]{TypedRateLimitingInterface: queue, tracker: tracker, added: map[T]uint64{}, taken: map[T]uint64{}}
}

// isCaughtUp reports whether no work was outstanding at some moment after
// ready was seen true, with ready read just before the call. Every item the
// watches queued before they were ready has then been published, along with
// the work it queued in turn. Once true, it stays true.
func (t *workTracker) isCaughtUp(ready bool) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	switch {
	case t.caughtUp:
	case !ready:
		t.wasReady = false
	case t.outstanding == 0 || (t.wasReady && t.drains > t.readyDrains):
		t.caughtUp = true
	case !t.wasReady:
		t.wasReady, t.readyDrains = true, t.drains
	}
	return t.caughtUp
}

func (q *trackedQueue[T]) Add(item T) {
	q.tracker.mu.Lock()
	if q.added[item] == 0 {
		q.tracker.outstanding++
	}
	q.added[item]++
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

// Done finishes the item unless it was added again while a worker held it:
// the queue then hands it out again.
func (q *trackedQueue[T]) Done(item T) {
	q.tracker.mu.Lock()
	if added := q.added[item]; added != 0 && added == q.taken[item] {
		delete(q.added, item)
		q.tracker.outstanding--
		if q.tracker.outstanding == 0 {
			q.tracker.drains++
		}
	}
	delete(q.taken, item)
	q.tracker.mu.Unlock()
	q.TypedRateLimitingInterface.Done(item)
}
