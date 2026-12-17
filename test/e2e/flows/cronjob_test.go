// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package flows

import (
	"time"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/yaml"

	kartav1alpha1 "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/test/e2e/recorder"
)

var _ = Describe("CronJob (built-in)", Ordered, Label("cronjob", "builtin"), func() {
	var rec *recorder.Recorder
	var fx recorder.Fixture

	BeforeAll(func(ctx SpecContext) {
		installKarta(ctx, "../../docs/catalog/batch-cronjob-v1.yaml", "batch-cronjob-v1")
		fx = recorder.Fixture{Operator: "cronjob", Version: operatorVersion("cronjob"), KartaName: "batch-cronjob-v1", KartaFile: "docs/catalog/batch-cronjob-v1.yaml"}
		rec = recorder.New(cfg).
			AddState(kartav1alpha1.InitializingStatus, Absent("status", "lastScheduleTime")).
			AddState(kartav1alpha1.RunningStatus, CronjobFired()).
			AddState(kartav1alpha1.SuspendedStatus, BoolTrue("spec", "suspend"))
	})

	It("initializing", func(ctx SpecContext) {
		out, err := recorder.NewFlow(rec, "initializing", "testdata/cronjob/initializing.yaml").
			Through(recorder.Reaches(kartav1alpha1.InitializingStatus)).Run(ctx)
		Expect(rec.Save(fx, out)).Error().NotTo(HaveOccurred())
		Expect(err).To(Succeed())
	})

	It("running", func(ctx SpecContext) {
		out, err := recorder.NewFlow(rec, "running", "testdata/cronjob/running.yaml").
			Through(recorder.Reaches(kartav1alpha1.RunningStatus)).Run(ctx)
		Expect(rec.Save(fx, out)).Error().NotTo(HaveOccurred())
		Expect(err).To(Succeed())
	})

	It("suspended", func(ctx SpecContext) {
		// A CronJob produces no watch event between create and its first fire, so Initializing is
		// declared but rarely observed; the walk usually starts at the fire.
		out, err := recorder.NewFlow(rec, "suspended", "testdata/cronjob/suspended.yaml").Through(
			recorder.Reaches(kartav1alpha1.InitializingStatus).Optional(),
			recorder.Reaches(kartav1alpha1.RunningStatus).Do(Suspend()),
			recorder.Reaches(kartav1alpha1.SuspendedStatus),
		).Run(ctx)
		Expect(rec.Save(fx, out)).Error().NotTo(HaveOccurred())
		Expect(err).To(Succeed())
	})

	It("resumed", func(ctx SpecContext) {
		// Run records from the first watch event after the create, and a suspended CronJob gets no
		// status update, so the flow would never see it Suspended. Create it here and Observe it from
		// that object instead. Resuming clears spec.suspend before the CronJob has ever fired, so it
		// reads Initializing until the next minute's fire sets status.lastScheduleTime.
		workload := &unstructured.Unstructured{}
		Expect(yaml.Unmarshal(readE2E("flows/testdata/cronjob/resumed.yaml"), workload)).To(Succeed())
		workload.SetNamespace(testNamespace)
		Expect(k8sClient.Create(ctx, workload)).To(Succeed())
		DeferCleanup(func(ctx SpecContext) {
			Expect(client.IgnoreNotFound(k8sClient.Delete(ctx, workload,
				client.PropagationPolicy(metav1.DeletePropagationForeground)))).To(Succeed())
			Eventually(func(g Gomega) {
				g.Expect(apierrors.IsNotFound(k8sClient.Get(ctx, client.ObjectKeyFromObject(workload), workload))).To(BeTrue())
			}, time.Minute, time.Second).Should(Succeed())
		})

		out, err := recorder.NewFlow(rec, "resumed", "").Through(
			recorder.Reaches(kartav1alpha1.SuspendedStatus).Do(Resume()),
			recorder.Reaches(kartav1alpha1.InitializingStatus),
			recorder.Reaches(kartav1alpha1.RunningStatus),
		).Observe(ctx, workload)
		Expect(rec.Save(fx, out)).Error().NotTo(HaveOccurred())
		Expect(err).To(Succeed())
	})

	It("born-suspended", func(ctx SpecContext) {
		out, err := recorder.NewFlow(rec, "born-suspended", "testdata/cronjob/born_suspended.yaml").
			Through(recorder.Reaches(kartav1alpha1.SuspendedStatus)).Run(ctx)
		Expect(rec.Save(fx, out)).Error().NotTo(HaveOccurred())
		Expect(err).To(Succeed())
	})
})
