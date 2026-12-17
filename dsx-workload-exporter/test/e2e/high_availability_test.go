//go:build e2e

// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package e2e

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	. "github.com/onsi/ginkgo/v2"
	corev1 "k8s.io/api/core/v1"
)

const (
	// The release with two replicas and leader election.
	haExporterNamespace = "exporter-e2e-ha"
	haWorkloadNamespace = "exporter-workloads-ha"
)

var _ = Describe("High availability", Serial, func() {
	It("serves workload metrics from one Lease holder through a holder deletion and a rolling update", func() {
		By("creating a namespace that only the highly available exporter observes, with one Pod")
		command("", "delete", "namespace", haWorkloadNamespace, "--ignore-not-found", "--wait=true", "--timeout=60s")
		submitWorkload("high-availability")
		DeferCleanup(func() {
			if !CurrentSpecReport().Failed() {
				command("", "delete", "namespace", haWorkloadNamespace, "--ignore-not-found", "--wait=false")
			}
		})
		var uid string
		eventually("the observed Pod exists", func() bool {
			out, err := kubectl("", "get", "pod", "sleeper", "-n", haWorkloadNamespace, "-o", "jsonpath={.metadata.uid}")
			uid = strings.TrimSpace(out)
			return err == nil && uid != ""
		})

		By("electing one holder that serves the Pod, while the ready standby serves only its diagnostics")
		first := waitForOneHolder(uid, nil)

		By("deleting the holder, after which another ready Pod takes the Lease and serves the Pod")
		command("", "delete", "pod", first.holder, "-n", haExporterNamespace, "--wait=false")
		// The standby or the replacement, whichever campaigns first after the
		// release: the replacement campaigns only after it becomes ready.
		second := waitForOneHolder(uid, []string{first.holder})

		By("restarting the Deployment, after which the rollout finishes and a new Pod holds the Lease")
		command("", "rollout", "restart", "deployment/dsx-workload-exporter", "-n", haExporterNamespace)
		waitForOneHolder(uid, []string{second.holder, second.standby})
	})
})

type haPair struct{ holder, standby string }

// waitForOneHolder waits for two ready exporter Pods, none of them excluded.
// The Lease must name one of them, and that Pod alone serves the observed Pod
// with dsx_exporter_leader 1. The other serves dsx_exporter_leader 0 and its
// own diagnostics only.
func waitForOneHolder(uid string, excluded []string) haPair {
	GinkgoHelper()
	var pair haPair
	eventually("one ready holder and one ready standby", func() bool {
		pair = haPair{}
		out, err := kubectl("", "get", "pods", "-n", haExporterNamespace, "-l", "app.kubernetes.io/name=dsx-workload-exporter", "-o", "json")
		var pods corev1.PodList
		if err != nil || json.Unmarshal([]byte(out), &pods) != nil {
			return false
		}
		var running []corev1.Pod
		for _, pod := range pods.Items {
			if pod.DeletionTimestamp != nil {
				continue
			}
			if slices.Contains(excluded, pod.Name) || !isPodReady(pod) {
				return false
			}
			running = append(running, pod)
		}
		if len(running) != 2 {
			return false
		}
		out, err = kubectl("", "get", "lease", "dsx-workload-exporter", "-n", haExporterNamespace, "-o", "jsonpath={.spec.holderIdentity}")
		if err != nil {
			return false
		}
		holder := strings.TrimSpace(out)
		for _, pod := range running {
			fs := pollMetricsAt(fmt.Sprintf("/api/v1/namespaces/%s/pods/%s:8080/proxy/metrics", haExporterNamespace, pod.Name))
			if fs == nil || len(fs["dsx_exporter_observation_valid"].GetMetric()) == 0 {
				return false
			}
			leader := fs["dsx_exporter_leader"].GetMetric()
			if pod.Name == holder {
				served := hasSingleGauge(matching(fs, "dsx_workload_pod_info", map[string]string{"pod_uid": uid}), 1) &&
					len(matching(fs, "dsx_workload_status", map[string]string{"workload_uid": uid})) > 0 &&
					len(matching(fs, "dsx_workload_created_timestamp_seconds", map[string]string{"workload_uid": uid})) == 1
				if !hasSingleGauge(leader, 1) || !served {
					return false
				}
				pair.holder = pod.Name
				continue
			}
			if !hasSingleGauge(leader, 0) {
				return false
			}
			// The Lease can change hands between the reads; a standby that
			// keeps serving these series never passes.
			for _, name := range []string{"dsx_workload_pod_info", "dsx_workload_status", "dsx_workload_created_timestamp_seconds"} {
				if len(fs[name].GetMetric()) != 0 {
					fmt.Fprintf(GinkgoWriter, "standby %s serves %s while the Lease names %s\n", pod.Name, name, holder)
					return false
				}
			}
			pair.standby = pod.Name
		}
		return pair.holder != "" && pair.standby != ""
	})
	return pair
}

func isPodReady(pod corev1.Pod) bool {
	for _, condition := range pod.Status.Conditions {
		if condition.Type == corev1.PodReady {
			return condition.Status == corev1.ConditionTrue
		}
	}
	return false
}
