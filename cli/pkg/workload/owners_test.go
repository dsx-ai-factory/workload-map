// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package workload

import (
	"context"
	"errors"
	"fmt"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	metadatafake "k8s.io/client-go/metadata/fake"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"
)

var replicaSetsGR = schema.GroupResource{Group: "apps", Resource: "replicasets"}

// denyList makes listing ReplicaSets forbidden.
func denyList(client *metadatafake.FakeMetadataClient) {
	client.PrependReactor("list", "replicasets", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(replicaSetsGR, "", errors.New("nope"))
	})
}

// denyGet makes reading a ReplicaSet by name forbidden, naming it in the error
// as the apiserver does.
func denyGet(client *metadatafake.FakeMetadataClient) {
	client.PrependReactor("get", "replicasets", func(action k8stesting.Action) (bool, runtime.Object, error) {
		name := action.(k8stesting.GetAction).GetName()
		return true, nil, apierrors.NewForbidden(replicaSetsGR, name, errors.New("nope"))
	})
}

// partialList builds one page of a metadata list, in the v1.List shape the
// fake client decodes a reactor's answer from.
func partialList(continueToken string, objects ...*unstructured.Unstructured) *metav1.List {
	GinkgoHelper()
	list := &metav1.List{ListMeta: metav1.ListMeta{Continue: continueToken}}
	for _, obj := range objects {
		var partial metav1.PartialObjectMetadata
		Expect(runtime.DefaultUnstructuredConverter.FromUnstructured(obj.Object, &partial)).To(Succeed())
		list.Items = append(list.Items, runtime.RawExtension{Object: &partial})
	}
	return list
}

var _ = Describe("OwnerWalker.TopLevel", func() {
	// Deployment stands in for a Karta-covered kind; ReplicaSet is not covered.
	covered := func(gk schema.GroupKind) bool { return gk == deploymentGVK.GroupKind() }

	var (
		deployment *unstructured.Unstructured
		replicaSet *unstructured.Unstructured
	)

	BeforeEach(func() {
		deployment = owned(deploymentGVK, "web", "deploy-uid", nil)
		replicaSet = owned(replicaSetGVK, "web-abc", "rs-uid", controllerOf(deploymentGVK, "web", "deploy-uid"))
	})

	topLevel := func(w *OwnerWalker, obj *unstructured.Unstructured) bool {
		GinkgoHelper()
		top, err := w.TopLevel(context.Background(), obj, covered)
		Expect(err).NotTo(HaveOccurred())
		return top
	}

	It("keeps an object with no owner, without a read", func() {
		client, mapper := fakeCluster()
		reads := countReads(client)

		Expect(topLevel(NewOwnerWalker(client, mapper), deployment)).To(BeTrue())
		Expect(reads).To(BeEmpty())
	})

	// The owner reference already names the kind, so no read is needed.
	It("drops an object whose controller is covered, without a read", func() {
		client, mapper := fakeCluster()
		reads := countReads(client)

		Expect(topLevel(NewOwnerWalker(client, mapper), replicaSet)).To(BeFalse())
		Expect(reads).To(BeEmpty())
	})

	It("drops an object whose chain reaches a covered kind through an uncovered one", func() {
		client, mapper := fakeCluster(deployment, replicaSet)
		reads := countReads(client)

		p := pod("web-abc-1", controllerOf(replicaSetGVK, "web-abc", "rs-uid"))
		Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeFalse())
		Expect(reads).To(Equal(map[string]int{"list": 1}))
	})

	// An uncovered wrapper is transparent: the walk passes through it, and the
	// object it owns surfaces as the workload.
	It("keeps an object whose chain ends at an uncovered owner", func() {
		wrapper := owned(replicaSetGVK, "wrapper", "wrapper-uid", nil)
		client, mapper := fakeCluster(wrapper)

		p := pod("wrapped", controllerOf(replicaSetGVK, "wrapper", "wrapper-uid"))
		Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeTrue())
	})

	// Flink and Strimzi tie a child to its workload only through a reference
	// that is not the controller.
	It("drops an object whose only owner is covered but not its controller", func() {
		client, mapper := fakeCluster()

		ref := controllerOf(deploymentGVK, "web", "deploy-uid")
		ref.Controller = ptr.To(false)
		p := pod("adopted", ref)
		Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeFalse())
	})

	// The controller says who manages an object, so a covered owner beside it
	// that is not the controller does not nest the object.
	It("follows the controller alone when an object has one", func() {
		wrapper := owned(replicaSetGVK, "wrapper", "wrapper-uid", nil)
		client, mapper := fakeCluster(wrapper)

		other := controllerOf(deploymentGVK, "web", "deploy-uid")
		other.Controller = ptr.To(false)
		p := pod("wrapped", controllerOf(replicaSetGVK, "wrapper", "wrapper-uid"))
		p.SetOwnerReferences(append(p.GetOwnerReferences(), *other))
		Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeTrue())
	})

	It("drops an object whose chain reaches a covered kind through an owner that is not a controller", func() {
		ref := controllerOf(deploymentGVK, "web", "deploy-uid")
		ref.Controller = ptr.To(false)
		middle := owned(replicaSetGVK, "middle", "middle-uid", nil)
		middle.SetOwnerReferences([]metav1.OwnerReference{*ref})
		client, mapper := fakeCluster(middle)

		p := pod("deep", controllerOf(replicaSetGVK, "middle", "middle-uid"))
		Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeFalse())
	})

	// notController copies ref with Controller cleared, so a walk follows it
	// next to the object's other owners.
	notController := func(ref *metav1.OwnerReference) metav1.OwnerReference {
		out := *ref
		out.Controller = ptr.To(false)
		return out
	}

	// unreadable names a kind discovery does not know, so its read fails.
	unreadable := notController(controllerOf(
		schema.GroupVersionKind{Group: "example.com", Version: "v1", Kind: "Unknown"}, "lost", "lost-uid"))

	// One owner that cannot be read must not hide a covered kind above another.
	DescribeTable("drops an object whose other owner reaches a covered kind after one cannot be read",
		func(unreadableFirst bool) {
			middle := owned(replicaSetGVK, "middle", "middle-uid", controllerOf(deploymentGVK, "web", "deploy-uid"))
			client, mapper := fakeCluster(middle)

			refs := []metav1.OwnerReference{unreadable, notController(controllerOf(replicaSetGVK, "middle", "middle-uid"))}
			if !unreadableFirst {
				refs[0], refs[1] = refs[1], refs[0]
			}
			p := pod("shared", nil)
			p.SetOwnerReferences(refs)
			Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeFalse())
		},
		Entry("unreadable owner first", true),
		Entry("unreadable owner last", false),
	)

	It("reports an owner it cannot read when no other owner reaches a covered kind", func() {
		wrapper := owned(replicaSetGVK, "wrapper", "wrapper-uid", nil)
		client, mapper := fakeCluster(wrapper)

		p := pod("shared", nil)
		p.SetOwnerReferences([]metav1.OwnerReference{
			unreadable, notController(controllerOf(replicaSetGVK, "wrapper", "wrapper-uid")),
		})
		top, err := NewOwnerWalker(client, mapper).TopLevel(context.Background(), &p, covered)
		Expect(err).To(MatchError(ContainSubstring("discover Unknown")))
		Expect(top).To(BeTrue())
	})

	// The owner is gone, so nothing owns the object any more.
	It("keeps an object whose owner no longer exists", func() {
		client, mapper := fakeCluster()

		p := pod("orphan", controllerOf(replicaSetGVK, "gone", "gone-uid"))
		Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeTrue())
	})

	// A same-name replacement is another object, so its owners are not ours.
	It("keeps an object whose owner was replaced under the same name", func() {
		client, mapper := fakeCluster(deployment, replicaSet)

		p := pod("web-abc-1", controllerOf(replicaSetGVK, "web-abc", "old-rs-uid"))
		Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeTrue())
	})

	// Stopping early must not read as top level, or a nested object becomes a
	// row with no signal.
	It("reports a chain it cannot walk to the end, and keeps the object", func() {
		loop := owned(replicaSetGVK, "loop", "loop-uid", controllerOf(replicaSetGVK, "loop", "loop-uid"))
		client, mapper := fakeCluster(loop)

		p := pod("loop-1", controllerOf(replicaSetGVK, "loop", "loop-uid"))
		top, err := NewOwnerWalker(client, mapper).TopLevel(context.Background(), &p, covered)
		Expect(err).To(MatchError(errChainTooLong))
		Expect(top).To(BeTrue())
	})

	// uncoveredChain builds maxOwnerDepth ReplicaSets, each controlled by the
	// next and the last by top, and a pod controlled by the first.
	uncoveredChain := func(top *metav1.OwnerReference) (unstructured.Unstructured, []*unstructured.Unstructured) {
		chain := make([]*unstructured.Unstructured, maxOwnerDepth)
		owner := top
		for i := maxOwnerDepth; i >= 1; i-- {
			name := fmt.Sprintf("rs-%d", i)
			uid := types.UID(name + "-uid")
			chain[i-1] = owned(replicaSetGVK, name, uid, owner)
			owner = controllerOf(replicaSetGVK, name, uid)
		}
		return pod("deep", owner), chain
	}

	// The last owner the walk may read still ends the chain on its own.
	It("keeps an object whose chain ends at the deepest owner it reads", func() {
		p, chain := uncoveredChain(nil)
		client, mapper := fakeCluster(chain...)

		Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeTrue())
	})

	It("drops an object whose deepest owner it reads is controlled by a covered kind", func() {
		p, chain := uncoveredChain(controllerOf(deploymentGVK, "web", "deploy-uid"))
		client, mapper := fakeCluster(chain...)

		Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeFalse())
	})

	// A path cut off at the depth limit must not hide a match on the same level.
	It("drops an object whose deepest owner matches beside a path cut off at the limit", func() {
		p, chain := uncoveredChain(controllerOf(deploymentGVK, "web", "deploy-uid"))
		loop := owned(replicaSetGVK, "loop", "loop-uid", controllerOf(replicaSetGVK, "loop", "loop-uid"))
		client, mapper := fakeCluster(append(chain, loop)...)

		p.SetOwnerReferences([]metav1.OwnerReference{
			notController(controllerOf(replicaSetGVK, "loop", "loop-uid")),
			notController(&p.GetOwnerReferences()[0]),
		})
		Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeFalse())
	})

	// A role can grant get on an owner kind without list.
	It("reads an owner by name when its kind may not be listed, once per owner", func() {
		client, mapper := fakeCluster(deployment, replicaSet)
		denyList(client)
		reads := countReads(client)

		walker := NewOwnerWalker(client, mapper)
		for _, name := range []string{"web-abc-1", "web-abc-2"} {
			p := pod(name, controllerOf(replicaSetGVK, "web-abc", "rs-uid"))
			Expect(topLevel(walker, &p)).To(BeFalse())
		}
		Expect(reads).To(Equal(map[string]int{"list": 1, "get": 1}))
	})

	It("keeps an object whose owner is gone from an owner kind it may not list", func() {
		client, mapper := fakeCluster()
		denyList(client)

		p := pod("orphan", controllerOf(replicaSetGVK, "gone", "gone-uid"))
		Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeTrue())
	})

	// The question cannot be answered, so the caller must hear about it.
	It("reports an owner kind it may neither list nor get, and keeps the object", func() {
		client, mapper := fakeCluster(deployment, replicaSet)
		denyList(client)
		denyGet(client)

		p := pod("web-abc-1", controllerOf(replicaSetGVK, "web-abc", "rs-uid"))
		top, err := NewOwnerWalker(client, mapper).TopLevel(context.Background(), &p, covered)
		Expect(apierrors.IsForbidden(err)).To(BeTrue())
		Expect(top).To(BeTrue())
	})

	// A CRD can stop serving the version an old owner reference names.
	It("follows an owner reference at a version the cluster no longer serves", func() {
		client, mapper := fakeCluster(deployment, replicaSet)

		old := controllerOf(replicaSetGVK, "web-abc", "rs-uid")
		old.APIVersion = "apps/v1beta2"
		p := pod("web-abc-1", old)
		Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeFalse())
	})

	// A page boundary must not hide an owner from the index.
	It("follows continuation tokens when listing owners", func() {
		client, mapper := fakeCluster()
		page := 0
		client.PrependReactor("list", "replicasets", func(k8stesting.Action) (bool, runtime.Object, error) {
			page++
			if page == 1 {
				return true, partialList("more", owned(replicaSetGVK, "first", "first-uid", nil)), nil
			}
			return true, partialList("", replicaSet), nil
		})

		p := pod("web-abc-1", controllerOf(replicaSetGVK, "web-abc", "rs-uid"))
		Expect(topLevel(NewOwnerWalker(client, mapper), &p)).To(BeFalse())
		Expect(page).To(Equal(2))
	})
})

var _ = Describe("WalkFailures", func() {
	It("groups objects by cause, in the order the causes were first met", func() {
		var failures WalkFailures
		failures.Add(errChainTooLong, "a")
		failures.Add(errors.New("forbidden"), "b")
		failures.Add(errChainTooLong, "c")

		Expect(failures.Warnings(func(cause string, objects []string) string {
			return fmt.Sprintf("%s: %v", cause, objects)
		})).To(Equal([]string{
			errChainTooLong.Error() + ": [a c]",
			"forbidden: [b]",
		}))
	})

	It("renders no warning when every walk succeeded", func() {
		var failures WalkFailures
		Expect(failures.Warnings(func(string, []string) string { return "x" })).To(BeEmpty())
	})
})
