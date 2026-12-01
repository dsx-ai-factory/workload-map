// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package runner

import "testing"

func TestRootOf(t *testing.T) {
	// Deployment chain, a LeaderWorkerSet worker chain through the leader Pod,
	// a bare Pod, and a Pod whose ReplicaSet is already gone.
	owners := map[string]string{
		"pod-a": "rs-1", "rs-1": "deploy-1", "deploy-1": "",
		"worker": "sts-w", "sts-w": "leader", "leader": "sts-l", "sts-l": "lws-1", "lws-1": "",
		"solo":   "",
		"orphan": "rs-gone",
	}
	for uid, want := range map[string]string{
		"pod-a": "deploy-1", "worker": "lws-1", "leader": "lws-1", "solo": "solo", "orphan": "", "unknown": "",
	} {
		if got := rootOf(uid, owners); got != want {
			t.Errorf("rootOf(%q) = %q, want %q", uid, got, want)
		}
	}

	loop := map[string]string{"a": "b", "b": "a"}
	if got := rootOf("a", loop); got != "" {
		t.Errorf("rootOf in an owner loop = %q, want empty", got)
	}
}

func TestCompareRows(t *testing.T) {
	expected := map[string]string{"p1": "w1", "p2": "w1", "p3": "w2"}
	ignored := map[string]bool{"orphan": true}
	row := func(pod, workload string, valid bool) podRow { return podRow{pod, workload, valid} }

	tests := map[string]struct {
		rows  []podRow
		want  rowCheck
		clean bool
	}{
		"every Pod has its row": {
			rows:  []podRow{row("p1", "w1", true), row("p2", "w1", true), row("p3", "w2", true)},
			want:  rowCheck{Pods: 3, Rows: 3},
			clean: true,
		},
		// The case a count comparison misses: one live Pod without a row, and a
		// row of a deleted Pod in its place.
		"missing plus stale has equal counts": {
			rows:  []podRow{row("p1", "w1", true), row("p2", "w1", true), row("gone", "w2", true)},
			want:  rowCheck{Pods: 3, Rows: 3, Missing: 1, Stale: 1},
			clean: false,
		},
		"row names the wrong workload": {
			rows:  []podRow{row("p1", "w1", true), row("p2", "w2", true), row("p3", "w2", true)},
			want:  rowCheck{Pods: 3, Rows: 3, WrongWorkload: 1},
			clean: false,
		},
		"invalid observation": {
			rows:  []podRow{row("p1", "w1", true), row("p2", "w1", false), row("p3", "w2", true)},
			want:  rowCheck{Pods: 3, Rows: 3, Invalid: 1},
			clean: false,
		},
		"two rows for one Pod": {
			rows:  []podRow{row("p1", "w1", true), row("p1", "w1", true), row("p2", "w1", true), row("p3", "w2", true)},
			want:  rowCheck{Pods: 3, Rows: 4, Duplicate: 1},
			clean: false,
		},
		"rows of a Pod being collected count neither way": {
			rows:  []podRow{row("p1", "w1", true), row("p2", "w1", true), row("p3", "w2", true), row("orphan", "w9", true)},
			want:  rowCheck{Pods: 3, Rows: 4},
			clean: true,
		},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			got := compareRows(expected, ignored, tc.rows)
			if got != tc.want || got.isClean() != tc.clean {
				t.Fatalf("compareRows = %+v (clean %v), want %+v (clean %v)", got, got.isClean(), tc.want, tc.clean)
			}
		})
	}

	if (rowCheck{}).isClean() {
		t.Error("a check without Pods is clean")
	}
}

// The Pods of a churned root keep Running until the garbage collector removes
// them; they must not count toward the planned Pods.
func TestCountLive(t *testing.T) {
	expected := map[string]string{"new-1": "root-new", "new-2": "root-new", "kept": "root-kept"}
	running := []string{"kept", "old-1", "old-2", "new-1"}
	if got := countLive(running, expected); got != 2 {
		t.Fatalf("countLive = %d, want 2 (kept and new-1)", got)
	}
}
