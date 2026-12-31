// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package flows

import (
	"os"
	"strings"
	"time"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	kartav1alpha1 "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/test/e2e/recorder"
)

var _ = Describe("DynamoGraphDeployment v1beta1", Ordered, Label("dynamo"), func() {
	var rec *recorder.Recorder
	var fx recorder.Fixture

	// The operator writes state and observedGeneration in one status update, so a successful
	// state whose observedGeneration trails the spec is the old state of a graph still coming up.
	generationCurrent := func(u *unstructured.Unstructured) bool {
		observed, found, err := unstructured.NestedInt64(u.Object, "status", "observedGeneration")
		return err == nil && found && observed == u.GetGeneration()
	}
	noMultinodeOrchestrator := func(u *unstructured.Unstructured) bool {
		conditions, _, _ := unstructured.NestedSlice(u.Object, "status", "conditions")
		for _, c := range conditions {
			cond, _ := c.(map[string]any)
			message, _ := cond["message"].(string)
			if cond["type"] == "Ready" && cond["status"] == "False" && strings.Contains(message, "no multinode orchestrator available") {
				return true
			}
		}
		return false
	}

	BeforeAll(func(ctx SpecContext) {
		installKarta(ctx, "../../docs/catalog/nvidia-com-dynamographdeployment-v1beta1.yaml", "nvidia-com-dynamographdeployment-v1beta1")
		ensureSecret(ctx, "hf-token-secret", map[string]string{"HF_TOKEN": "dummy"})
		fx = recorder.Fixture{Operator: "dynamo", Version: operatorVersion("dynamo"), KartaName: "nvidia-com-dynamographdeployment-v1beta1", KartaFile: "docs/catalog/nvidia-com-dynamographdeployment-v1beta1.yaml"}
		successful := PhaseEq("successful", "status", "state")
		rec = recorder.New(cfg).
			SetTimeout(8*time.Minute).
			AddState(kartav1alpha1.InitializingStatus, func(u *unstructured.Unstructured) bool {
				return PhaseAny([]string{"initializing", "pending"}, "status", "state")(u) || (successful(u) && !generationCurrent(u))
			}).
			AddState(kartav1alpha1.RunningStatus, AllOf(successful, generationCurrent)).
			AddState(kartav1alpha1.FailedStatus, AllOf(PhaseEq("failed", "status", "state"), noMultinodeOrchestrator))
	})

	It("running", func(ctx SpecContext) {
		out, err := recorder.NewFlow(rec, "running", "testdata/dynamo/v1beta1-running.yaml").Through(
			recorder.Reaches(kartav1alpha1.InitializingStatus),
			recorder.Reaches(kartav1alpha1.RunningStatus),
		).Run(ctx)
		Expect(rec.Save(fx, out)).Error().NotTo(HaveOccurred())
		Expect(err).To(Succeed())
	})

	It("initializing", func(ctx SpecContext) {
		out, err := recorder.NewFlow(rec, "initializing", "testdata/dynamo/v1beta1-initializing.yaml").Through(
			recorder.Reaches(kartav1alpha1.InitializingStatus)).Run(ctx)
		Expect(rec.Save(fx, out)).Error().NotTo(HaveOccurred())
		Expect(err).To(Succeed())
	})

	It("scaled", func(ctx SpecContext) {
		// A merge patch replaces the whole components list, so the patch carries every component.
		patch, err := os.ReadFile("testdata/dynamo/v1beta1-scale-decode.json")
		Expect(err).NotTo(HaveOccurred())
		out, err := recorder.NewFlow(rec, "scaled", "testdata/dynamo/v1beta1-scaled.yaml").Through(
			recorder.Reaches(kartav1alpha1.InitializingStatus).Optional(),
			recorder.Reaches(kartav1alpha1.RunningStatus).Do(&recorder.Action{Type: recorder.ActionScale, Patch: patch}),
			recorder.Reaches(kartav1alpha1.InitializingStatus).Optional(),
			recorder.Reaches(kartav1alpha1.RunningStatus).With(IntEq(2, "status", "components", "decode", "readyReplicas")),
		).Run(ctx)
		Expect(rec.Save(fx, out)).Error().NotTo(HaveOccurred())
		Expect(err).To(Succeed())
	})

	It("no-multinode-orchestrator", func(ctx SpecContext) {
		out, err := recorder.NewFlow(rec, "no-multinode-orchestrator", "testdata/dynamo/v1beta1-no-multinode-orchestrator.yaml").Through(
			recorder.Reaches(kartav1alpha1.InitializingStatus).Optional(),
			recorder.Reaches(kartav1alpha1.FailedStatus),
		).Run(ctx)
		Expect(rec.Save(fx, out)).Error().NotTo(HaveOccurred())
		Expect(err).To(Succeed())
	})
})
