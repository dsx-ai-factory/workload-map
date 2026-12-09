// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package definitions

import (
	"errors"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/runtime/schema"

	v1alpha1 "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
)

// failingMapper is a RESTMapper whose discovery read fails.
type failingMapper struct {
	meta.RESTMapper
}

func (failingMapper) KindFor(schema.GroupVersionResource) (schema.GroupVersionKind, error) {
	return schema.GroupVersionKind{}, errors.New("connection refused")
}

// mapperFor is a RESTMapper that discovers gvks, with their lowercase plural as
// the resource.
func mapperFor(gvks ...schema.GroupVersionKind) meta.RESTMapper {
	mapper := meta.NewDefaultRESTMapper(nil)
	for _, gvk := range gvks {
		mapper.Add(gvk, meta.RESTScopeNamespace)
	}
	return mapper
}

var _ = Describe("Resolver ResolveToken", func() {
	var resolver *Resolver

	BeforeEach(func() {
		resolver = New([]*v1alpha1.Karta{
			newKarta("deployment", deploymentGVK),
			newKarta("dynamo-alpha", dynamoAlphaGVK),
			newKarta("dynamo-beta", dynamoBetaGVK),
		}, nil)
	})

	It("resolves a plural through discovery", func() {
		defs, err := resolver.ResolveToken(mapperFor(deploymentGVK), "Deployments")
		Expect(err).NotTo(HaveOccurred())
		Expect(namesOf(defs)).To(Equal([]string{"deployment"}))
	})

	It("falls back to the definitions when discovery does not know the type", func() {
		defs, err := resolver.ResolveToken(mapperFor(), "deployment")
		Expect(err).NotTo(HaveOccurred())
		Expect(namesOf(defs)).To(Equal([]string{"deployment"}))
	})

	It("returns every claimant of a token that names several covered versions", func() {
		defs, err := resolver.ResolveToken(mapperFor(), "DynamoGraphDeployment")
		Expect(err).NotTo(HaveOccurred())
		Expect(namesOf(defs)).To(ConsistOf("dynamo-alpha", "dynamo-beta"))
	})

	It("narrows by the kind.version.group form", func() {
		defs, err := resolver.ResolveToken(mapperFor(), "dynamographdeployment.v1beta1.nvidia.com")
		Expect(err).NotTo(HaveOccurred())
		Expect(namesOf(defs)).To(Equal([]string{"dynamo-beta"}))
	})

	It("returns nothing for an uncovered token", func() {
		defs, err := resolver.ResolveToken(mapperFor(), "milvus")
		Expect(err).NotTo(HaveOccurred())
		Expect(defs).To(BeEmpty())
	})

	It("reports a type several definitions claim instead of trying another reading", func() {
		colliding := New(nil, []*v1alpha1.Karta{
			newKarta("first", deploymentGVK),
			newKarta("second", deploymentGVK),
		})
		_, err := colliding.ResolveToken(mapperFor(deploymentGVK), "deployments")
		Expect(err).To(MatchError(ErrAmbiguous))
	})

	It("reports a failed discovery read rather than an unknown type", func() {
		_, err := resolver.ResolveToken(failingMapper{}, "deployments")
		Expect(err).To(MatchError(ContainSubstring("connection refused")))
		Expect(errors.Is(err, ErrAmbiguous)).To(BeFalse())
	})
})

var _ = Describe("Resolver Match", func() {
	It("matches the kind alone, ignoring case, and narrows by group", func() {
		resolver := New([]*v1alpha1.Karta{
			newKarta("deployment", deploymentGVK),
			newKarta("other-deployment", schema.GroupVersionKind{Group: "example.com", Version: "v1", Kind: "Deployment"}),
		}, nil)

		Expect(namesOf(resolver.Match("deployment"))).To(ConsistOf("deployment", "other-deployment"))
		Expect(namesOf(resolver.Match("Deployment.apps"))).To(Equal([]string{"deployment"}))
		Expect(namesOf(resolver.Match("deployment.v1.example.com"))).To(Equal([]string{"other-deployment"}))
	})
})

var _ = Describe("Resolver ResolveAnyVersion", func() {
	var resolver *Resolver

	BeforeEach(func() {
		resolver = New([]*v1alpha1.Karta{
			newKarta("deployment", deploymentGVK),
			newKarta("dynamo-alpha", dynamoAlphaGVK),
		}, nil)
	})

	It("prefers the definition at the manifest's own version", func() {
		defs, err := resolver.ResolveAnyVersion(deploymentGVK)
		Expect(err).NotTo(HaveOccurred())
		Expect(namesOf(defs)).To(Equal([]string{"deployment"}))
	})

	It("resolves a manifest at an uncovered version to its group and kind", func() {
		defs, err := resolver.ResolveAnyVersion(dynamoBetaGVK)
		Expect(err).NotTo(HaveOccurred())
		Expect(namesOf(defs)).To(Equal([]string{"dynamo-alpha"}))
	})

	It("returns nothing for an uncovered group and kind", func() {
		defs, err := resolver.ResolveAnyVersion(milvusGVK)
		Expect(err).NotTo(HaveOccurred())
		Expect(defs).To(BeEmpty())
	})

	It("reports a version several definitions claim", func() {
		colliding := New(nil, []*v1alpha1.Karta{
			newKarta("first", deploymentGVK),
			newKarta("second", deploymentGVK),
		})
		_, err := colliding.ResolveAnyVersion(deploymentGVK)
		Expect(err).To(MatchError(ErrAmbiguous))
	})
})

var _ = Describe("Resolver CoveredVersions", func() {
	It("lists each kind once with its versions most stable first", func() {
		resolver := New([]*v1alpha1.Karta{
			newKarta("dynamo-alpha", dynamoAlphaGVK),
			newKarta("dynamo-beta", dynamoBetaGVK),
			newKarta("deployment", deploymentGVK),
			newRootlessKarta("rootless"),
		}, nil)

		versions, kinds := resolver.CoveredVersions()

		dynamo := dynamoAlphaGVK.GroupKind()
		Expect(kinds).To(Equal([]schema.GroupKind{deploymentGVK.GroupKind(), dynamo}))
		Expect(versions[dynamo]).To(Equal([]string{"v1beta1", "v1alpha1"}))
		Expect(versions[deploymentGVK.GroupKind()]).To(Equal([]string{"v1"}))
	})
})
