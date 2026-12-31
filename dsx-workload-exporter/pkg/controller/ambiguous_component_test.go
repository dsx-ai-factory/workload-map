// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package controller

import (
	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"

	inventory "github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/kartadefinitioninventory"
	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/store"
	api "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/instructions"
)

var _ = Describe("Pod matching several components", func() {
	It("is not attributed, and a previous attribution is kept but marked failed", func() {
		r := newRootLifetimeRuntime(GinkgoTB(), Config{})
		selectOverlappingPodDefinition(r)
		podWatch := rootLifetimeWatch(GinkgoTB(), r, podGVK, "", true)
		ambiguous := ambiguousComponentPod("fresh", "fresh-uid", "a", "b")
		// Attributed to "b" first: "a" sorts first, so keeping "b" proves the old record survives.
		relabelled := ambiguousComponentPod("relabelled", "relabelled-uid", "b")
		sibling := ambiguousComponentPod("sibling", "sibling-uid", "a")
		for _, pod := range []*unstructured.Unstructured{ambiguous, relabelled, sibling} {
			Expect(r.state.applyWatchEvent(podWatch, pod, false)).To(Succeed())
		}
		drainRootLifetimeQueues(GinkgoTB(), r)

		fresh := r.state.deps.Publications.Pod(ambiguous.GetUID())
		Expect(fresh).NotTo(BeNil())
		Expect(fresh.HasValue).To(BeFalse(), "a first-time ambiguous Pod must not be attributed")
		Expect(fresh.Error).To(Equal(store.ReasonEvaluationFailed))

		Expect(r.state.deps.Publications.Pod(relabelled.GetUID()).Record.Component).To(Equal("b"))
		relabelled = ambiguousComponentPod("relabelled", "relabelled-uid", "a", "b")
		relabelled.SetResourceVersion("2")
		Expect(r.state.applyWatchEvent(podWatch, relabelled, false)).To(Succeed())
		drainRootLifetimeQueues(GinkgoTB(), r)
		kept := r.state.deps.Publications.Pod(relabelled.GetUID())
		Expect(kept.HasValue).To(BeTrue())
		Expect(kept.Record.Component).To(Equal("b"))
		Expect(kept.Error).To(Equal(store.ReasonEvaluationFailed))

		unique := r.state.deps.Publications.Pod(sibling.GetUID())
		Expect(unique.HasValue).To(BeTrue())
		Expect(unique.Error).To(BeEmpty())
		Expect(unique.Record.Component).To(Equal("a"))
	})

	It("keeps an associated Pod's workload identity without picking a component", func() {
		r, podWatch, targetWatch := newAssociationRuntime()
		selectOverlappingPodDefinition(r)
		pod := ambiguousComponentPod("member", "member-uid", "a", "b")
		pod.SetLabels(map[string]string{"example.org/group": "group", "example.org/a": "true", "example.org/b": "true"})
		target := rootLifetimeObject(associationTestGVK, "ns", "group", "group-uid")
		target.SetOwnerReferences([]metav1.OwnerReference{associationOwner(pod)})
		Expect(r.state.applyWatchEvent(podWatch, pod, false)).To(Succeed())
		Expect(r.state.applyWatchEvent(targetWatch, target, false)).To(Succeed())
		drainRootLifetimeQueues(GinkgoTB(), r)

		result := r.state.deps.Publications.Pod(pod.GetUID())
		Expect(result).NotTo(BeNil())
		Expect(result.HasValue).To(BeTrue())
		Expect(result.Record.Workload).To(Equal(storedRef(refOf(target))))
		Expect(result.Record.Component).NotTo(BeElementOf("a", "b"), "an ambiguous Pod must not fall back to either match")
	})
})

// selectOverlappingPodDefinition selects a Pod definition whose two pod-bearing
// components "a" and "b" match on independent labels, so one Pod can match both.
func selectOverlappingPodDefinition(r *Runtime) {
	GinkgoHelper()
	podDefinition, err := catalog.Get(podGVK)
	Expect(err).To(Succeed())
	definition := podDefinition.DeepCopy()
	definition.Name = "overlapping-pod"
	root := &definition.Spec.StructureDefinition.RootComponent
	template := root.SpecDefinition
	root.SpecDefinition = nil
	rootName := root.Name
	for _, name := range []string{"a", "b"} {
		definition.Spec.StructureDefinition.ChildComponents = append(definition.Spec.StructureDefinition.ChildComponents, api.ComponentDefinition{
			Name:           name,
			OwnerRef:       &rootName,
			SpecDefinition: template.DeepCopy(),
			PodSelector: &api.PodSelector{ComponentTypeSelector: &api.ComponentTypeSelector{
				KeyPath: `.metadata.labels["example.org/` + name + `"]`,
			}},
		})
	}
	summary, err := instructions.NewStructureSummary(definition)
	Expect(err).To(Succeed())
	r.state.selectedDefinitions[podGVK.GroupKind()] = selectedDefinition{Selection: inventory.Selection{
		Definition: definition, GVK: podGVK, Origin: inventory.Origin{Name: definition.Name, Source: inventory.SourceCatalog},
	}, summary: summary}
}

func ambiguousComponentPod(name string, uid types.UID, components ...string) *unstructured.Unstructured {
	pod := rootLifetimeObject(podGVK, "ns", name, uid)
	labels := map[string]string{}
	for _, component := range components {
		labels["example.org/"+component] = "true"
	}
	pod.SetLabels(labels)
	return pod
}
