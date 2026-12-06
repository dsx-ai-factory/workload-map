// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package runner

import (
	"context"
	"fmt"
	"time"

	"github.com/prometheus/common/model"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/workloads"
)

// rowCheck compares the exporter Pod rows with the live load Pods, by UID.
type rowCheck struct {
	Pods          int // live load Pods with a resolvable workload root
	Rows          int // exporter rows in the load namespaces
	Missing       int // live Pods without a row
	Stale         int // rows for Pods that no longer exist
	WrongWorkload int // rows whose workload_uid is not the Pod's root
	Invalid       int // rows with observation_valid other than true
	Duplicate     int // Pods with more than one row
}

// podRow is one dsx_workload_pod_info series.
type podRow struct {
	podUID      string
	workloadUID string
	valid       bool
}

// ownerResources are the kinds an owner chain of the load passes through. Pods
// are in the list because a LeaderWorkerSet worker StatefulSet is owned by its
// leader Pod.
var ownerResources = []schema.GroupVersionResource{
	{Version: "v1", Resource: "pods"},
	{Group: "apps", Version: "v1", Resource: "replicasets"},
	{Group: "apps", Version: "v1", Resource: "statefulsets"},
	{Group: "batch", Version: "v1", Resource: "jobs"},
	workloads.Deployment.Resource,
	workloads.JobSet.Resource,
	workloads.LeaderWorkerSet.Resource,
}

// isClean reports whether every live Pod has exactly one valid row that names
// its workload root, and no row names a Pod that is gone.
func (c rowCheck) isClean() bool {
	return c.Pods > 0 && c.Missing == 0 && c.Stale == 0 && c.WrongWorkload == 0 && c.Invalid == 0 && c.Duplicate == 0
}

// compareRows checks the rows against expected, which maps each live load Pod UID
// to the UID of its workload root. Rows of Pods in ignored (live, but with an
// owner chain that is being collected) count neither way.
func compareRows(expected map[string]string, ignored map[string]bool, rows []podRow) rowCheck {
	c := rowCheck{Pods: len(expected), Rows: len(rows)}
	seen := map[string]int{}
	for _, row := range rows {
		if ignored[row.podUID] {
			continue
		}
		root, live := expected[row.podUID]
		switch {
		case !live:
			c.Stale++
			continue
		case row.workloadUID != root:
			c.WrongWorkload++
		case !row.valid:
			c.Invalid++
		}
		seen[row.podUID]++
	}
	for uid := range expected {
		switch n := seen[uid]; {
		case n == 0:
			c.Missing++
		case n > 1:
			c.Duplicate++
		}
	}
	return c
}

// rootOf follows controller owner references from uid to the object without a
// controller. It returns "" when the chain reaches an object that is not in
// owners, which happens while the garbage collector removes a churned root's
// children.
func rootOf(uid string, owners map[string]string) string {
	for range 16 {
		owner, known := owners[uid]
		if !known {
			return ""
		}
		if owner == "" {
			return uid
		}
		uid = owner
	}
	return ""
}

// loadView is one look at the load: every live load Pod mapped to the UID of its
// workload root, and the live Pods whose owner chain is being collected.
type loadView struct {
	expected map[string]string
	ignored  map[string]bool
}

// countLive counts the Running Pods that belong to a live workload root.
func countLive(running []string, expected map[string]string) int {
	n := 0
	for _, uid := range running {
		if _, live := expected[uid]; live {
			n++
		}
	}
	return n
}

// observeLoad maps every live load Pod to its workload root, from metadata-only
// lists of each kind on the owner chains. An object being deleted is not in the
// map, so the Pods under a churned root fall out of expected and into ignored.
func (r *Runner) observeLoad(ctx context.Context) (loadView, error) {
	owners := map[string]string{}
	var pods []string
	for _, gvr := range ownerResources {
		var list *metav1.PartialObjectMetadataList
		err := retryAPI(ctx, func(ctx context.Context) (err error) {
			list, err = r.meta.Resource(gvr).Namespace("").List(ctx, metav1.ListOptions{ResourceVersion: "0"})
			return err
		})
		if err != nil {
			return loadView{}, fmt.Errorf("list %s: %w", gvr.Resource, err)
		}
		for _, obj := range list.Items {
			if !workloads.IsLoadNamespace(obj.Namespace) || obj.DeletionTimestamp != nil {
				continue
			}
			owner := ""
			if ref := metav1.GetControllerOfNoCopy(&obj); ref != nil {
				owner = string(ref.UID)
			}
			owners[string(obj.UID)] = owner
			if gvr.Resource == "pods" {
				pods = append(pods, string(obj.UID))
			}
		}
	}
	view := loadView{expected: map[string]string{}, ignored: map[string]bool{}}
	for _, uid := range pods {
		if root := rootOf(uid, owners); root != "" {
			view.expected[uid] = root
		} else {
			view.ignored[uid] = true
		}
	}
	return view, nil
}

// checkRows compares the rows of one exporter Pod with the live load Pods. Rows
// of an exporter Pod replaced moments ago can still be in Prometheus, so only
// the named Pod counts.
func (r *Runner) checkRows(ctx context.Context, view loadView, exporterPod string) (rowCheck, error) {
	vec, err := r.prom.Query(ctx, fmt.Sprintf(`dsx_workload_pod_info{%s,pod=%q}`, loadNamespaces, exporterPod), time.Now())
	if err != nil {
		return rowCheck{}, err
	}
	rows := make([]podRow, 0, len(vec))
	for _, s := range vec {
		rows = append(rows, podRow{
			podUID:      string(s.Metric[model.LabelName("pod_uid")]),
			workloadUID: string(s.Metric[model.LabelName("workload_uid")]),
			valid:       s.Metric[model.LabelName("observation_valid")] == "true",
		})
	}
	return compareRows(view.expected, view.ignored, rows), nil
}
