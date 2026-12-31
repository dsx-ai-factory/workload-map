// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package instructions

import (
	"context"
	"errors"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog/kartas"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/jq/execution"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/resource"
)

// leafSpec describes one pod-bearing child component. A nil selector means the
// component has no PodSelector at all.
type leafSpec struct {
	name     string
	selector *v1alpha1.ComponentTypeSelector
}

var (
	matchRoleTrain = &v1alpha1.ComponentTypeSelector{KeyPath: ".metadata.labels.role", Value: ptr.To("train")}
	matchNothing   = &v1alpha1.ComponentTypeSelector{KeyPath: ".metadata.labels.role", Value: ptr.To("serve")}
	invalidJQ      = &v1alpha1.ComponentTypeSelector{KeyPath: ".invalid[[[syntax"}
	// Valid syntax that fails at run time: a string cannot be iterated.
	runtimeErrorJQ = &v1alpha1.ComponentTypeSelector{KeyPath: ".metadata.name[]"}
)

func kartaWithLeaves(leaves ...leafSpec) *v1alpha1.Karta {
	children := make([]v1alpha1.ComponentDefinition, 0, len(leaves))
	for _, l := range leaves {
		child := v1alpha1.ComponentDefinition{
			Name: l.name,
			SpecDefinition: &v1alpha1.SpecDefinition{
				PodTemplateSpecPath: ptr.To(".spec." + l.name + ".template"),
			},
		}
		if l.selector != nil {
			child.PodSelector = &v1alpha1.PodSelector{ComponentTypeSelector: l.selector}
		}
		children = append(children, child)
	}
	return &v1alpha1.Karta{
		Spec: v1alpha1.KartaSpec{
			StructureDefinition: v1alpha1.StructureDefinition{
				RootComponent:   v1alpha1.ComponentDefinition{Name: "root"},
				ChildComponents: children,
			},
		},
	}
}

func podWith(labels, annotations map[string]string) *corev1.Pod {
	return &corev1.Pod{ObjectMeta: metav1.ObjectMeta{
		Name: "p", Namespace: "default", Labels: labels, Annotations: annotations,
	}}
}

var _ = Describe("InferPodComponent with overlapping selectors", func() {
	trainPod := podWith(map[string]string{"role": "train"}, nil)

	DescribeTable("resolves a pod against every pod-bearing component",
		func(leaves []leafSpec, wantName, wantErr string, wantAmbiguous []string) {
			summary, err := NewStructureSummary(kartaWithLeaves(leaves...))
			Expect(err).NotTo(HaveOccurred())
			before := append([]string(nil), summary.leafComponents...)

			name, err := InferPodComponent(context.Background(), resource.NewPodQuerier(trainPod), summary)

			Expect(name).To(Equal(wantName))
			if wantErr == "" {
				Expect(err).NotTo(HaveOccurred())
			} else {
				Expect(err).To(MatchError(ContainSubstring(wantErr)))
			}
			var ambiguous *AmbiguousPodComponentError
			Expect(errors.As(err, &ambiguous)).To(Equal(wantAmbiguous != nil), "got %v", err)
			if wantAmbiguous != nil {
				Expect(*ambiguous).To(Equal(AmbiguousPodComponentError{PodName: "p", Components: wantAmbiguous}))
			}
			Expect(summary.leafComponents).To(Equal(before), "leaf order is shared state and must not change")
		},
		Entry("two-way overlap names both components, sorted",
			[]leafSpec{{"worker", matchRoleTrain}, {"master", matchRoleTrain}},
			"", "pod p matches multiple components: master, worker", []string{"master", "worker"}),
		Entry("three-way overlap names all components, sorted",
			[]leafSpec{{"c", matchRoleTrain}, {"a", matchRoleTrain}, {"b", matchRoleTrain}},
			"", "matches multiple components: a, b, c", []string{"a", "b", "c"}),
		Entry("three-way overlap in reversed definition order gives the same error",
			[]leafSpec{{"b", matchRoleTrain}, {"a", matchRoleTrain}, {"c", matchRoleTrain}},
			"", "matches multiple components: a, b, c", []string{"a", "b", "c"}),
		Entry("selector error before a match is returned",
			[]leafSpec{{"leaf1", invalidJQ}, {"leaf2", matchRoleTrain}},
			"", "failed to check if pod matches component leaf1", nil),
		Entry("selector error after a match is no longer hidden",
			[]leafSpec{{"leaf1", matchRoleTrain}, {"leaf2", invalidJQ}},
			"", "failed to check if pod matches component leaf2", nil),
		Entry("selector error wins over an ambiguity seen before it",
			[]leafSpec{{"a", matchRoleTrain}, {"b", matchRoleTrain}, {"c", invalidJQ}},
			"", "failed to check if pod matches component c", nil),
		Entry("component without a pod selector is skipped",
			[]leafSpec{{"plain", nil}, {"trainer", matchRoleTrain}},
			"trainer", "", nil),
		Entry("single match among non-matching components",
			[]leafSpec{{"server", matchNothing}, {"trainer", matchRoleTrain}},
			"trainer", "", nil),
		Entry("only the matching components are named, sorted",
			[]leafSpec{{"z", matchRoleTrain}, {"server", matchNothing}, {"plain", nil}, {"m", matchRoleTrain}},
			"", "matches multiple components: m, z", []string{"m", "z"}),
		Entry("no match keeps the existing error",
			[]leafSpec{{"server", matchNothing}, {"other", matchNothing}},
			"", "no component found for pod p", nil),
	)

	It("treats every pod spec format as pod-bearing", func() {
		karta := kartaWithLeaves(leafSpec{"template", matchRoleTrain}, leafSpec{"spec", matchRoleTrain}, leafSpec{"fragmented", matchRoleTrain})
		children := karta.Spec.StructureDefinition.ChildComponents
		children[1].SpecDefinition = &v1alpha1.SpecDefinition{PodSpecPath: ptr.To(".spec.spec")}
		children[2].SpecDefinition = &v1alpha1.SpecDefinition{FragmentedPodSpecDefinition: &v1alpha1.FragmentedPodSpecDefinition{
			LabelsPath: ptr.To(".spec.fragmented.labels"),
		}}
		summary, err := NewStructureSummary(karta)
		Expect(err).NotTo(HaveOccurred())

		name, err := InferPodComponent(context.Background(), resource.NewPodQuerier(trainPod), summary)

		Expect(name).To(BeEmpty())
		Expect(err).To(MatchError(ContainSubstring("matches multiple components: fragmented, spec, template")))
	})

	It("returns a run-time selector failure with its execution error intact", func() {
		summary, err := NewStructureSummary(kartaWithLeaves(leafSpec{"a", matchRoleTrain}, leafSpec{"b", runtimeErrorJQ}))
		Expect(err).NotTo(HaveOccurred())

		name, err := InferPodComponent(context.Background(), resource.NewPodQuerier(trainPod), summary)

		Expect(name).To(BeEmpty())
		Expect(err).To(MatchError(ContainSubstring("failed to check if pod matches component b")))
		var execErr *execution.JQExecutionError
		Expect(errors.As(err, &execErr)).To(BeTrue(), "got %v", err)
	})

	DescribeTable("resolves LWS pods with the built-in LWS definition",
		func(labels, annotations map[string]string, wantName, wantErr string) {
			summary, err := NewStructureSummary(kartas.LWS())
			Expect(err).NotTo(HaveOccurred())

			name, err := InferPodComponent(context.Background(), resource.NewPodQuerier(podWith(labels, annotations)), summary)

			Expect(name).To(Equal(wantName))
			if wantErr == "" {
				Expect(err).NotTo(HaveOccurred())
			} else {
				Expect(err).To(MatchError(ContainSubstring(wantErr)))
			}
		},
		Entry("leader pod",
			map[string]string{"leaderworkerset.sigs.k8s.io/worker-index": "0"}, nil,
			"leader", ""),
		Entry("worker pod",
			map[string]string{"leaderworkerset.sigs.k8s.io/worker-index": "1"},
			map[string]string{"leaderworkerset.sigs.k8s.io/leader-name": "x"},
			"worker", ""),
		Entry("pod carrying both leader and worker markers",
			map[string]string{"leaderworkerset.sigs.k8s.io/worker-index": "0"},
			map[string]string{"leaderworkerset.sigs.k8s.io/leader-name": "x"},
			"", "matches multiple components: leader, worker"),
		Entry("worker pod with an empty leader-name annotation",
			map[string]string{"leaderworkerset.sigs.k8s.io/worker-index": "1"},
			map[string]string{"leaderworkerset.sigs.k8s.io/leader-name": ""},
			"worker", ""),
		Entry("leader marker plus an empty leader-name annotation",
			map[string]string{"leaderworkerset.sigs.k8s.io/worker-index": "0"},
			map[string]string{"leaderworkerset.sigs.k8s.io/leader-name": ""},
			"", "matches multiple components: leader, worker"),
	)
})
