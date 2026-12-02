// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package kube

import (
	"context"
	"errors"
	"fmt"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/discovery"
	discoveryfake "k8s.io/client-go/discovery/fake"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"

	v1alpha1 "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog/kartas"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/definitions"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/view"
)

var (
	deploymentGVK = schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "Deployment"}
	deploymentGVR = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	widgetGVK     = schema.GroupVersionKind{Group: "example.com", Version: "v1", Kind: "Widget"}
)

// deployment is a minimal Deployment with one replica.
func deployment(namespace, name string) *unstructured.Unstructured {
	obj := &unstructured.Unstructured{}
	obj.SetGroupVersionKind(deploymentGVK)
	obj.SetNamespace(namespace)
	obj.SetName(name)
	Expect(unstructured.SetNestedField(obj.Object, int64(1), "spec", "replicas")).To(Succeed())
	return obj
}

func fakeDynamic(objects ...runtime.Object) *dynamicfake.FakeDynamicClient {
	return dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{deploymentGVR: "DeploymentList"}, objects...)
}

// restMapper serves gvks, namespaced. Default versions let an unversioned
// lookup find a kind, as discovery does.
func restMapper(gvks ...schema.GroupVersionKind) meta.RESTMapper {
	groupVersions := make([]schema.GroupVersion, 0, len(gvks))
	for _, gvk := range gvks {
		groupVersions = append(groupVersions, gvk.GroupVersion())
	}
	mapper := meta.NewDefaultRESTMapper(groupVersions)
	for _, gvk := range gvks {
		mapper.Add(gvk, meta.RESTScopeNamespace)
	}
	return mapper
}

func kartaFor(name string, gvk schema.GroupVersionKind) *v1alpha1.Karta {
	return &v1alpha1.Karta{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Spec: v1alpha1.KartaSpec{StructureDefinition: v1alpha1.StructureDefinition{
			RootComponent: v1alpha1.ComponentDefinition{
				Name: "root",
				Kind: &v1alpha1.GroupVersionKind{Group: gvk.Group, Version: gvk.Version, Kind: gvk.Kind},
			},
		}},
	}
}

func catalogDeployment() definitions.Definition {
	return definitions.Definition{Karta: kartas.Deployment(), Origin: definitions.OriginCatalog}
}

func namesOf(views []view.View) []string {
	names := make([]string, 0, len(views))
	for _, view := range views {
		names = append(names, view.Name)
	}
	return names
}

// ownerStub reports the objects named in nested as owned by a covered kind, and
// fails the walk for those named in broken.
type ownerStub struct {
	nested map[string]bool
	broken map[string]error
}

func (s ownerStub) TopLevel(_ context.Context, obj *unstructured.Unstructured, _ func(schema.GroupKind) bool) (bool, error) {
	return !s.nested[obj.GetName()], s.broken[obj.GetName()]
}

// groupFailure is a discovery client whose read of some API groups failed.
type groupFailure struct {
	discovery.DiscoveryInterface
	failed map[schema.GroupVersion]error
}

func (d groupFailure) ServerGroupsAndResources() ([]*metav1.APIGroup, []*metav1.APIResourceList, error) {
	if len(d.failed) == 0 {
		return nil, nil, nil
	}
	return nil, nil, &discovery.ErrGroupDiscoveryFailed{Groups: d.failed}
}

// contextDiscovery is a context-aware discovery client that fails with the
// error of the context it is given.
type contextDiscovery struct {
	*discoveryfake.FakeDiscovery
}

func (contextDiscovery) ServerGroupsAndResourcesWithContext(
	ctx context.Context,
) ([]*metav1.APIGroup, []*metav1.APIResourceList, error) {
	return nil, nil, ctx.Err()
}

var _ = Describe("List", func() {
	ctx := context.Background()

	It("lists the covered type in the namespace and resolves each object", func() {
		dyn := fakeDynamic(deployment("team", "a"), deployment("team", "b"), deployment("other", "c"))

		views, searched, warnings, err := List(ctx, dyn, restMapper(deploymentGVK), catalogDeployment(),
			ListOptions{Namespace: "team"})
		Expect(err).NotTo(HaveOccurred())
		Expect(warnings).To(BeEmpty())
		Expect(searched).To(Equal("team"))
		Expect(namesOf(views)).To(ConsistOf("a", "b"))
	})

	It("keeps the workloads whose phase matches", func() {
		dyn := fakeDynamic(deployment("team", "a"))
		mapper := restMapper(deploymentGVK)

		views, _, _, err := List(ctx, dyn, mapper, catalogDeployment(),
			ListOptions{Namespace: "team", Phases: []string{"Undefined"}})
		Expect(err).NotTo(HaveOccurred())
		Expect(namesOf(views)).To(Equal([]string{"a"}))

		views, _, _, err = List(ctx, dyn, mapper, catalogDeployment(),
			ListOptions{Namespace: "team", Phases: []string{"Failed"}})
		Expect(err).NotTo(HaveOccurred())
		Expect(views).To(BeEmpty())
	})

	It("reads a named workload and reports a missing one", func() {
		dyn := fakeDynamic(deployment("team", "a"))
		mapper := restMapper(deploymentGVK)

		views, _, _, err := List(ctx, dyn, mapper, catalogDeployment(), ListOptions{Namespace: "team", Name: "a"})
		Expect(err).NotTo(HaveOccurred())
		Expect(namesOf(views)).To(Equal([]string{"a"}))

		_, _, _, err = List(ctx, dyn, mapper, catalogDeployment(), ListOptions{Namespace: "team", Name: "gone"})
		Expect(err).To(MatchError(ErrWorkloadNotFound))
		Expect(err).To(MatchError(`Deployment "gone" not found in namespace team`))
	})

	It("rejects a name combined with a selector", func() {
		_, _, _, err := List(ctx, fakeDynamic(deployment("team", "a")), restMapper(deploymentGVK), catalogDeployment(),
			ListOptions{Namespace: "team", Name: "a", Selector: "env=prod"})
		Expect(err).To(MatchError(ErrNameWithSelector))
	})

	It("rejects a name for a namespaced type without a namespace", func() {
		_, _, _, err := List(ctx, fakeDynamic(deployment("team", "a")), restMapper(deploymentGVK), catalogDeployment(),
			ListOptions{Name: "a"})
		Expect(err).To(MatchError(ErrNameWithoutNamespace))
		Expect(err).To(MatchError(`Deployment "a": a name needs a namespace`))
	})

	It("reports a type the cluster does not serve", func() {
		_, _, _, err := List(ctx, fakeDynamic(), restMapper(), catalogDeployment(), ListOptions{})
		Expect(err).To(MatchError(ErrNotInstalled))
		Expect(err).To(MatchError("Deployment is not installed in this cluster"))
	})

	It("keeps a denied listing an error the caller can recognize", func() {
		dyn := fakeDynamic()
		dyn.PrependReactor("list", "deployments", func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewForbidden(deploymentGVR.GroupResource(), "", errors.New("nope"))
		})

		_, _, _, err := List(ctx, dyn, restMapper(deploymentGVK), catalogDeployment(), ListOptions{Namespace: "team"})
		Expect(apierrors.IsForbidden(err)).To(BeTrue())
		Expect(err.Error()).To(HavePrefix("not allowed to list Deployment"))
	})
})

var _ = Describe("ListAllTypes", func() {
	ctx := context.Background()

	var cluster Cluster

	BeforeEach(func() {
		cluster = Cluster{
			Dynamic:   fakeDynamic(deployment("team", "top"), deployment("team", "nested")),
			Discovery: groupFailure{DiscoveryInterface: &discoveryfake.FakeDiscovery{Fake: &k8stesting.Fake{}}},
			Mapper:    restMapper(deploymentGVK),
		}
	})

	It("lists the top-level workloads and drops the ones a covered workload owns", func() {
		resolver := definitions.New([]*v1alpha1.Karta{kartas.Deployment()}, nil)
		owners := ownerStub{nested: map[string]bool{"nested": true}}

		views, warnings, err := ListAllTypes(ctx, cluster, resolver, owners, ListOptions{Namespace: "team"})
		Expect(err).NotTo(HaveOccurred())
		Expect(warnings).To(BeEmpty())
		Expect(namesOf(views)).To(Equal([]string{"top"}))
	})

	It("keeps a workload whose owner chain could not be walked, grouping the warnings by cause", func() {
		resolver := definitions.New([]*v1alpha1.Karta{kartas.Deployment()}, nil)
		denied := errors.New("replicasets is forbidden")
		owners := ownerStub{broken: map[string]error{"top": denied, "nested": denied}}

		views, warnings, err := ListAllTypes(ctx, cluster, resolver, owners, ListOptions{Namespace: "team"})
		Expect(err).NotTo(HaveOccurred())
		Expect(namesOf(views)).To(ConsistOf("top", "nested"))
		Expect(warnings).To(HaveLen(1))
		Expect(warnings[0]).To(MatchRegexp(`^listing Deployment/\w+ and 1 more, though they may belong to another workload: replicasets is forbidden$`))
	})

	It("keeps a workload whose owner walk failed, even when the walk reported it nested", func() {
		resolver := definitions.New([]*v1alpha1.Karta{kartas.Deployment()}, nil)
		denied := errors.New("replicasets is forbidden")
		owners := ownerStub{nested: map[string]bool{"top": true}, broken: map[string]error{"top": denied}}

		views, warnings, err := ListAllTypes(ctx, cluster, resolver, owners, ListOptions{Namespace: "team"})
		Expect(err).NotTo(HaveOccurred())
		Expect(namesOf(views)).To(ConsistOf("top", "nested"))
		Expect(warnings).To(Equal([]string{
			"listing Deployment/top, though it may belong to another workload: replicasets is forbidden",
		}))
	})

	It("names every failed version of a covered kind's API group", func() {
		resolver := definitions.New([]*v1alpha1.Karta{kartas.Deployment(), kartaFor("widget", widgetGVK)}, nil)
		cluster.Discovery = groupFailure{failed: map[schema.GroupVersion]error{
			{Group: "example.com", Version: "v1beta1"}: errors.New("502"),
			widgetGVK.GroupVersion():                   errors.New("503"),
		}}

		_, warnings, err := ListAllTypes(ctx, cluster, resolver, ownerStub{}, ListOptions{Namespace: "team"})
		Expect(err).NotTo(HaveOccurred())
		Expect(warnings).To(Equal([]string{
			"not listing Widget: API discovery failed for example.com/v1: 503; example.com/v1beta1: 502",
		}))
	})

	It("passes the caller's context to discovery", func() {
		resolver := definitions.New([]*v1alpha1.Karta{kartas.Deployment()}, nil)
		cluster.Discovery = contextDiscovery{&discoveryfake.FakeDiscovery{Fake: &k8stesting.Fake{}}}
		canceled, cancel := context.WithCancel(ctx)
		cancel()

		_, _, err := ListAllTypes(canceled, cluster, resolver, ownerStub{}, ListOptions{Namespace: "team"})
		Expect(err).To(MatchError(context.Canceled))
	})

	It("warns about a covered kind whose API group failed discovery", func() {
		resolver := definitions.New([]*v1alpha1.Karta{kartas.Deployment(), kartaFor("widget", widgetGVK)}, nil)
		cluster.Discovery = groupFailure{failed: map[schema.GroupVersion]error{
			widgetGVK.GroupVersion(): errors.New("503"),
		}}

		views, warnings, err := ListAllTypes(ctx, cluster, resolver, ownerStub{}, ListOptions{Namespace: "team"})
		Expect(err).NotTo(HaveOccurred())
		Expect(views).To(HaveLen(2))
		Expect(warnings).To(Equal([]string{"not listing Widget: API discovery failed for example.com/v1: 503"}))
	})

	It("skips an absent kind silently", func() {
		resolver := definitions.New([]*v1alpha1.Karta{kartas.Deployment(), kartaFor("widget", widgetGVK)}, nil)

		_, warnings, err := ListAllTypes(ctx, cluster, resolver, ownerStub{}, ListOptions{Namespace: "team"})
		Expect(err).NotTo(HaveOccurred())
		Expect(warnings).To(BeEmpty())
	})

	It("warns about a kind the cluster serves only at an uncovered version", func() {
		v99 := widgetGVK
		v99.Version = "v99"
		resolver := definitions.New([]*v1alpha1.Karta{kartaFor("widget", v99)}, nil)
		cluster.Mapper = restMapper(widgetGVK)

		views, warnings, err := ListAllTypes(ctx, cluster, resolver, ownerStub{}, ListOptions{})
		Expect(err).NotTo(HaveOccurred())
		Expect(views).To(BeEmpty())
		Expect(warnings).To(Equal([]string{
			`not listing Widget: Karta "widget" covers example.com/v99/Widget, but the cluster serves example.com/v1/Widget`,
		}))
	})

	It("leaves out a filtered workload without warning about its owner chain", func() {
		resolver := definitions.New([]*v1alpha1.Karta{kartas.Deployment()}, nil)
		owners := ownerStub{broken: map[string]error{"top": errors.New("replicasets is forbidden")}}

		views, warnings, err := ListAllTypes(ctx, cluster, resolver, owners,
			ListOptions{Namespace: "team", Phases: []string{"Failed"}})
		Expect(err).NotTo(HaveOccurred())
		Expect(views).To(BeEmpty())
		Expect(warnings).To(BeEmpty())
	})

	It("lists without failed-group warnings or owner checks when given neither", func() {
		resolver := definitions.New([]*v1alpha1.Karta{kartas.Deployment(), kartaFor("widget", widgetGVK)}, nil)
		cluster.Discovery = nil

		views, warnings, err := ListAllTypes(ctx, cluster, resolver, nil, ListOptions{Namespace: "team"})
		Expect(err).NotTo(HaveOccurred())
		Expect(warnings).To(BeEmpty())
		Expect(namesOf(views)).To(ConsistOf("top", "nested"))
	})

	It("rejects a name, since it lists every type", func() {
		resolver := definitions.New([]*v1alpha1.Karta{kartas.Deployment()}, nil)

		_, _, err := ListAllTypes(ctx, cluster, resolver, ownerStub{}, ListOptions{Name: "top"})
		Expect(err).To(MatchError(ErrNameAcrossTypes))
	})

	It("fails when discovery cannot be read at all", func() {
		resolver := definitions.New([]*v1alpha1.Karta{kartas.Deployment()}, nil)
		cluster.Discovery = brokenDiscovery{}

		_, _, err := ListAllTypes(ctx, cluster, resolver, ownerStub{}, ListOptions{})
		Expect(err).To(MatchError(ContainSubstring("kubernetes discovery")))
	})
})

// brokenDiscovery is a discovery client that cannot reach the server.
type brokenDiscovery struct {
	discovery.DiscoveryInterface
}

func (brokenDiscovery) ServerGroupsAndResources() ([]*metav1.APIGroup, []*metav1.APIResourceList, error) {
	return nil, nil, errors.New("connection refused")
}

var _ = Describe("WalkFailures", func() {
	It("groups objects by cause, in the order the causes were first met", func() {
		tooLong := errors.New("owner chain too long")
		var failures WalkFailures
		failures.Add(tooLong, "a")
		failures.Add(errors.New("forbidden"), "b")
		failures.Add(tooLong, "c")

		Expect(failures.Warnings(func(cause string, objects []string) string {
			return fmt.Sprintf("%s: %v", cause, objects)
		})).To(Equal([]string{
			"owner chain too long: [a c]",
			"forbidden: [b]",
		}))
	})

	It("renders no warning when every walk succeeded", func() {
		var failures WalkFailures
		Expect(failures.Warnings(func(string, []string) string { return "x" })).To(BeEmpty())
	})
})
