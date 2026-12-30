//go:build e2e

// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package e2e

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	corev1 "k8s.io/api/core/v1"
)

const (
	// The release with two replicas and leader election.
	haExporterNamespace = "exporter-e2e-ha"
	haWorkloadNamespace = "exporter-workloads-ha"
	// haPermittedGap bounds the time between two scrape rounds in which a Pod
	// serves the observed Pod. A release that fails leaves the handover to the
	// 3s leaseDuration that up.sh sets, and the next try comes within 1.2
	// times the 500ms retryPeriod. Scraping once a second adds up to a second
	// on each side.
	haPermittedGap = 6 * time.Second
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

		By("deleting the holder, after which another Pod takes the Lease and serves the Pod")
		stopRecording := recordScrapes(uid)
		command("", "delete", "pod", first.holder, "-n", haExporterNamespace, "--wait=false")
		// The standby or the replacement, whichever campaigns first after the
		// release: the replacement campaigns only after it has published its cache.
		second := waitForOneHolder(uid, []string{first.holder})
		expectHandover("holder deletion", stopRecording())

		By("restarting the Deployment, after which the rollout finishes and a new Pod holds the Lease")
		stopRecording = recordScrapes(uid)
		command("", "rollout", "restart", "deployment/dsx-workload-exporter", "-n", haExporterNamespace)
		waitForOneHolder(uid, []string{second.holder, second.standby})
		expectHandover("rolling update", stopRecording())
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

// haScrape is one exporter Pod's answer during a disruption.
type haScrape struct {
	pod    string
	leader float64
	serves bool
}

// haRound is one scrape of every exporter Pod, terminating ones included. A Pod
// that does not answer is left out.
type haRound struct {
	at      time.Time
	scrapes []haScrape
}

// recordScrapes scrapes every exporter Pod once a second until the returned
// function stops it. The function returns the rounds: the first taken when
// recording starts, the last after it stops.
func recordScrapes(uid string) func() []haRound {
	stop := make(chan struct{})
	result := make(chan []haRound, 1)
	go func() {
		defer GinkgoRecover()
		var rounds []haRound
		// Sent even when a failed assertion ends the recording early.
		defer func() { result <- rounds }()
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		rounds = append(rounds, scrapeRound(uid))
		for {
			select {
			case <-stop:
				rounds = append(rounds, scrapeRound(uid))
				return
			case <-ticker.C:
				rounds = append(rounds, scrapeRound(uid))
			}
		}
	}()
	return func() []haRound {
		close(stop)
		return <-result
	}
}

func scrapeRound(uid string) haRound {
	round := haRound{at: time.Now()}
	out, err := kubectl("", "--request-timeout=2s", "get", "pods", "-n", haExporterNamespace,
		"-l", "app.kubernetes.io/name=dsx-workload-exporter", "-o", "jsonpath={.items[*].metadata.name}")
	if err != nil {
		return round
	}
	names := strings.Fields(out)
	scrapes := make([]*haScrape, len(names))
	var wg sync.WaitGroup
	for i, name := range names {
		wg.Go(func() {
			defer GinkgoRecover()
			fs := pollMetricsAt(fmt.Sprintf("/api/v1/namespaces/%s/pods/%s:8080/proxy/metrics", haExporterNamespace, name), "--request-timeout=2s")
			leader := fs["dsx_exporter_leader"].GetMetric()
			if len(leader) != 1 {
				fmt.Fprintf(GinkgoWriter, "scrape round at %s: %s left out, metrics read: %t, %d dsx_exporter_leader samples\n",
					round.at.Format(time.RFC3339Nano), name, fs != nil, len(leader))
				return
			}
			scrapes[i] = &haScrape{
				pod:    name,
				leader: leader[0].GetGauge().GetValue(),
				serves: len(matching(fs, "dsx_workload_pod_info", map[string]string{"pod_uid": uid})) > 0,
			}
		})
	}
	wg.Wait()
	for _, scrape := range scrapes {
		if scrape != nil {
			round.scrapes = append(round.scrapes, *scrape)
		}
	}
	return round
}

// expectHandover checks the rounds recorded through a disruption. A Pod serves
// the observed Pod exactly when it reports dsx_exporter_leader 1. Two Pods never
// serve it in two rounds in a row: one round can catch a handover between the
// scrapes of two Pods. The observed Pod is never missing for longer than
// haPermittedGap, counted from the start of recording, when a holder served it.
func expectHandover(disruption string, rounds []haRound) {
	GinkgoHelper()
	Expect(rounds).NotTo(BeEmpty())
	lastServed, longestGap, overlaps := rounds[0].at, time.Duration(0), 0
	previousOverlap := false
	for _, round := range rounds {
		serving := 0
		for _, scrape := range round.scrapes {
			Expect(scrape.serves).To(Equal(scrape.leader == 1),
				"%s: %s reports dsx_exporter_leader %v and serves the Pod: %t, at %s", disruption, scrape.pod, scrape.leader, scrape.serves, round.at.Format(time.RFC3339Nano))
			if scrape.serves {
				serving++
			}
		}
		overlap := serving > 1
		Expect(overlap && previousOverlap).To(BeFalse(), "%s: two Pods serve the Pod in two rounds in a row, at %s", disruption, round.at.Format(time.RFC3339Nano))
		previousOverlap = overlap
		if overlap {
			overlaps++
		}
		if serving > 0 {
			longestGap = max(longestGap, round.at.Sub(lastServed))
			lastServed = round.at
		}
	}
	fmt.Fprintf(GinkgoWriter, "%s: %d rounds, longest time between rounds with a serving Pod %s, %d rounds with two\n",
		disruption, len(rounds), longestGap.Round(time.Millisecond), overlaps)
	Expect(longestGap).To(BeNumerically("<=", haPermittedGap), "%s: the Pod was not served for %s", disruption, longestGap)
	Expect(lastServed).To(BeTemporally("==", rounds[len(rounds)-1].at), "%s: no Pod serves the Pod at the end", disruption)
}

func isPodReady(pod corev1.Pod) bool {
	for _, condition := range pod.Status.Conditions {
		if condition.Type == corev1.PodReady {
			return condition.Status == corev1.ConditionTrue
		}
	}
	return false
}
