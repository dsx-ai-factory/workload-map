// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package definitions

import (
	"errors"
	"fmt"
	"slices"
	"strconv"
	"time"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"

	v1alpha1 "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog/kartas"
)

var kartasResource = schema.GroupResource{Group: "run.ai", Resource: "kartas"}

// kartaObjects renders listed Karta objects that all claim apps/v1 Deployment
// as their root component.
func kartaObjects(names ...string) []unstructured.Unstructured {
	objects := make([]unstructured.Unstructured, 0, len(names))
	for _, name := range names {
		objects = append(objects, unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "run.ai/v1alpha1", "kind": "Karta",
			"metadata": map[string]any{"name": name},
			"spec": map[string]any{"structureDefinition": map[string]any{
				"rootComponent": map[string]any{
					"name": "root",
					"kind": map[string]any{"group": "apps", "version": "v1", "kind": "Deployment"},
				},
			}},
		}})
	}
	return objects
}

var _ = Describe("ReadWarning", func() {
	It("warns when the Karta CRD is not installed", func() {
		err := fmt.Errorf("list Karta definitions: %w", apierrors.NewNotFound(kartasResource, ""))

		got := ReadWarning(err)
		Expect(got.Reason).To(Equal(ReasonNoCRD))
		Expect(got.Message).To(ContainSubstring("kartas.run.ai"))
	})

	It("warns and names the resource when listing is forbidden", func() {
		err := fmt.Errorf("list Karta definitions: %w",
			apierrors.NewForbidden(kartasResource, "", errors.New("RBAC: access denied")))

		got := ReadWarning(err)
		Expect(got.Reason).To(Equal(ReasonForbidden))
		Expect(got.Message).To(ContainSubstring("kartas.run.ai"))
		Expect(got.Message).To(ContainSubstring("list"))
	})

	It("warns with the cause for any other failure", func() {
		err := fmt.Errorf("list Karta definitions: %w", errors.New("connection refused"))

		got := ReadWarning(err)
		Expect(got.Reason).To(Equal(ReasonUnreachable))
		Expect(got.Message).To(ContainSubstring("connection refused"))
	})

	It("never leaks apimachinery no-match wording", func() {
		err := fmt.Errorf("list Karta definitions: %w", apierrors.NewNotFound(kartasResource, ""))

		got := ReadWarning(err)
		Expect(got.Message).NotTo(ContainSubstring("no matches for kind"))
	})
})

var _ = Describe("Load", func() {
	It("loads the built-in catalog alone without cluster objects", func() {
		resolver, warnings := Load(nil, false)

		Expect(warnings).To(BeEmpty())

		list := resolver.List()
		stable := slices.DeleteFunc(catalog.List(), func(karta *v1alpha1.Karta) bool { return karta.Spec.Experimental })
		Expect(list).To(HaveLen(len(stable)))
		for _, def := range list {
			Expect(def.Origin).To(Equal(OriginCatalog))
		}
	})

	DescribeTable("filters experimental catalog definitions",
		func(enabled bool) {
			resolver, warnings := Load(nil, enabled)
			Expect(warnings).To(BeEmpty())
			gvk := catalog.RootKey(kartas.KueueWorkload())
			def, err := resolver.Resolve(gvk)
			if enabled {
				Expect(err).NotTo(HaveOccurred())
				Expect(def.Karta.Spec.Experimental).To(BeTrue())
			} else {
				Expect(err).To(MatchError(ErrNotFound))
				Expect(resolver.ByRootKind(gvk.Kind)).To(BeEmpty())
				_, err = resolver.ByName(kartas.KueueWorkload().Name)
				Expect(err).To(MatchError(ErrNameNotFound))
			}
		},
		Entry("default", false),
		Entry("enabled", true),
	)

	DescribeTable("filters cluster definitions before applying catalog overrides",
		func(enabled bool) {
			cluster := kartas.Deployment()
			cluster.Name = "experimental-deployment"
			cluster.Spec.Experimental = true
			raw, err := runtime.DefaultUnstructuredConverter.ToUnstructured(cluster)
			Expect(err).NotTo(HaveOccurred())

			resolver, warnings := Load([]unstructured.Unstructured{{Object: raw}}, enabled)
			Expect(warnings).To(BeEmpty())
			def, err := resolver.Resolve(deploymentGVK)
			Expect(err).NotTo(HaveOccurred())
			if enabled {
				Expect(def.Karta.Name).To(Equal(cluster.Name))
				Expect(def.Origin).To(Equal(OriginCluster))
			} else {
				Expect(def.Karta.Name).To(Equal(kartas.Deployment().Name))
				Expect(def.Origin).To(Equal(OriginCatalog))
			}
		},
		Entry("default retains stable catalog fallback", false),
		Entry("opt-in permits experimental cluster override", true),
	)

	It("does not warn about collisions between excluded cluster definitions", func() {
		objects := kartaObjects("first", "second")
		for i := range objects {
			Expect(unstructured.SetNestedField(objects[i].Object, true, "spec", "experimental")).To(Succeed())
		}

		resolver, warnings := Load(objects, false)
		Expect(warnings).To(BeEmpty())
		def, err := resolver.Resolve(deploymentGVK)
		Expect(err).NotTo(HaveOccurred())
		Expect(def.Origin).To(Equal(OriginCatalog))

		_, warnings = Load(objects, true)
		Expect(warnings).To(HaveLen(1))
		Expect(warnings[0].Reason).To(Equal(ReasonCollision))
	})

	It("merges cluster definitions over the catalog", func() {
		resolver, warnings := Load(kartaObjects("cluster-deployment"), false)

		Expect(warnings).To(BeEmpty())
		def, err := resolver.Resolve(deploymentGVK)
		Expect(err).NotTo(HaveOccurred())
		Expect(def.Karta.Name).To(Equal("cluster-deployment"))
		Expect(def.Origin).To(Equal(OriginCluster))
	})

	DescribeTable("warns once per cluster collision",
		func(names []string, want string) {
			resolver, warnings := Load(kartaObjects(names...), false)

			Expect(warnings).To(HaveLen(1))
			Expect(warnings[0].Reason).To(Equal(ReasonCollision))
			Expect(warnings[0].Message).To(Equal(want))

			_, err := resolver.Resolve(deploymentGVK)
			Expect(err).To(MatchError(ErrAmbiguous))
		},
		Entry("two claimants",
			[]string{"aaa-deployment", "zzz-deployment"},
			"2 cluster Karta definitions claim apps/v1/Deployment: "+
				`"aaa-deployment", "zzz-deployment"`,
		),
		Entry("four claimants",
			[]string{"zzz-deployment", "aaa-deployment", "ccc-deployment", "bbb-deployment"},
			"4 cluster Karta definitions claim apps/v1/Deployment: "+
				`"aaa-deployment", "bbb-deployment", "ccc-deployment", "zzz-deployment"`,
		),
	)
})

// clusterKartas renders every catalog definition the way the API server hands it
// back: the typed spec as unstructured, plus the metadata and status only a
// server sets. It returns the objects to serve and the Kartas they must convert
// back into, so the whole spec tree is covered rather than a sample of fields.
func clusterKartas() ([]unstructured.Unstructured, []*v1alpha1.Karta) {
	GinkgoHelper()

	stamped := catalog.List()
	// Local, not UTC: metav1.Time unmarshals to local time, so a UTC stamp would
	// come back in a different location and defeat the comparison.
	served := metav1.Date(2026, 1, 15, 10, 0, 0, 0, time.Local)
	objects := make([]unstructured.Unstructured, 0, len(stamped))
	for i, karta := range stamped {
		karta.TypeMeta = metav1.TypeMeta{APIVersion: "run.ai/v1alpha1", Kind: "Karta"}
		karta.UID = types.UID(fmt.Sprintf("4c9f4b6e-9f2e-4b2f-9d3a-%012d", i))
		karta.ResourceVersion = strconv.Itoa(4711 + i)
		karta.Generation = 3
		karta.CreationTimestamp = served
		karta.Status = v1alpha1.KartaStatus{Conditions: []metav1.Condition{{
			Type:               "Validated",
			Status:             metav1.ConditionTrue,
			Reason:             "SchemaAccepted",
			LastTransitionTime: served,
			ObservedGeneration: 3,
		}}}

		raw, err := runtime.DefaultUnstructuredConverter.ToUnstructured(karta)
		Expect(err).NotTo(HaveOccurred())
		objects = append(objects, unstructured.Unstructured{Object: raw})
	}
	return objects, stamped
}

var _ = Describe("convert", func() {
	It("silently skips excluded experimental definitions before decoding their spec", func() {
		experimental := unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "run.ai/v1alpha1", "kind": "Karta",
			"metadata": map[string]any{"name": "experimental"},
			"spec":     map[string]any{"experimental": true, "structureDefinition": "future-schema"},
		}}
		loaded, warnings := convert([]unstructured.Unstructured{experimental}, false)
		Expect(loaded).To(BeEmpty())
		Expect(warnings).To(BeEmpty())

		_, warnings = convert([]unstructured.Unstructured{experimental}, true)
		Expect(warnings).To(HaveLen(1))
		Expect(warnings[0].Reason).To(Equal(ReasonInvalid))
	})

	It("converts the cluster payload into typed Kartas", func() {
		objects, want := clusterKartas()

		kartas, warnings := convert(objects, true)
		Expect(warnings).To(BeEmpty())
		Expect(kartas).To(ConsistOf(want))
	})

	It("skips a definition it cannot read and keeps the rest", func() {
		// A field whose type this build does not expect, as CRD schema skew
		// against a newer operator would produce.
		skewed := unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "run.ai/v1alpha1", "kind": "Karta",
			"metadata": map[string]any{"name": "skewed"},
			"spec": map[string]any{"structureDefinition": map[string]any{
				"rootComponent": map[string]any{
					"name": "dep",
					"kind": map[string]any{"group": "apps", "version": int64(1), "kind": "Deployment"},
				},
			}},
		}}
		objects, want := clusterKartas()

		kartas, warnings := convert(append(objects, skewed), true)
		Expect(kartas).To(ConsistOf(want))
		Expect(warnings).To(HaveLen(1))
		Expect(warnings[0].Reason).To(Equal(ReasonInvalid))
		Expect(warnings[0].Message).To(ContainSubstring(`skipping Karta definition "skewed"`))
	})

	It("returns no definitions and no warnings for an empty cluster", func() {
		kartas, warnings := convert(nil, false)
		Expect(warnings).To(BeEmpty())
		Expect(kartas).To(BeEmpty())
	})
})

var _ = Describe("LoadCatalog", func() {
	DescribeTable("lists the built-in catalog alone, honoring the experimental opt-in",
		func(enabled bool) {
			want := catalog.List()
			if !enabled {
				want = slices.DeleteFunc(want, func(karta *v1alpha1.Karta) bool { return karta.Spec.Experimental })
			}

			list := LoadCatalog(enabled).List()
			Expect(list).To(HaveLen(len(want)))
			for _, def := range list {
				Expect(def.Origin).To(Equal(OriginCatalog))
			}

			_, err := LoadCatalog(enabled).ByName(kartas.KueueWorkload().Name)
			if enabled {
				Expect(err).NotTo(HaveOccurred())
			} else {
				Expect(err).To(MatchError(ErrNameNotFound))
			}
		},
		Entry("default", false),
		Entry("enabled", true),
	)
})
