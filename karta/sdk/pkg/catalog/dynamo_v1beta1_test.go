// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package catalog

import (
	"context"
	"strings"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	v1alpha1 "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog/kartas"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/resource"
)

var _ = Describe("DynamoGraphDeployment v1beta1 replicas", func() {
	ctx := context.Background()
	karta := kartas.DynamoV1beta1()
	child := func(name string) v1alpha1.ComponentDefinition {
		for _, c := range karta.Spec.StructureDefinition.ChildComponents {
			if c.Name == name {
				return c
			}
		}
		Fail("no child component " + name)
		return v1alpha1.ComponentDefinition{}
	}
	member := func(name string) v1alpha1.PodGroupMemberDefinition {
		for _, m := range karta.Spec.Instructions.GangScheduling.PodGroups[0].Members {
			if m.ComponentName == name {
				return m
			}
		}
		Fail("no gang member " + name)
		return v1alpha1.PodGroupMemberDefinition{}
	}
	pod := func(labels map[string]string) *resource.PodQuerier {
		base := map[string]string{
			"nvidia.com/dynamo-graph-deployment-name": "graph",
			"nvidia.com/dynamo-component":             "decode",
		}
		for k, v := range labels {
			base[k] = v
		}
		return resource.NewPodQuerier(&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Labels: base}})
	}
	lws := func(group, worker, key string) *resource.PodQuerier {
		return pod(map[string]string{
			"leaderworkerset.sigs.k8s.io/group-index":  group,
			"leaderworkerset.sigs.k8s.io/worker-index": worker,
			"leaderworkerset.sigs.k8s.io/group-key":    key,
		})
	}
	grove := func(replica, clique string) *resource.PodQuerier {
		return pod(map[string]string{
			"grove.io/podcliquescalinggroup":               "graph-0-decode",
			"grove.io/podcliquescalinggroup-replica-index": replica,
			"grove.io/podclique":                           "graph-0-decode-" + replica + "-" + clique,
		})
	}
	role := func(p *resource.PodQuerier, name string) string {
		c := child(name)
		ok, err := p.MatchesComponentType(ctx, c.PodSelector.ComponentTypeSelector)
		Expect(err).NotTo(HaveOccurred())
		Expect(ok).To(BeTrue(), "pod is not a %s", name)
		key, found, err := p.ExtractReplicaKey(ctx, c.PodSelector.ReplicaSelector)
		Expect(err).NotTo(HaveOccurred())
		Expect(found).To(BeTrue())
		return key
	}
	gang := func(p *resource.PodQuerier, name string) []string {
		keys, err := p.ExtractGroupKeys(ctx, member(name).GroupByKeyPaths)
		Expect(err).NotTo(HaveOccurred())
		return keys
	}

	It("keeps the groups of two DisaggregatedSet revisions apart when both number from 0", func() {
		oldLeader, oldWorker := lws("0", "0", "2308c767"), lws("0", "1", "2308c767")
		newLeader, newWorker := lws("0", "0", "fc70890f"), lws("0", "1", "fc70890f")

		Expect(role(oldLeader, "leader")).NotTo(Equal(role(newLeader, "leader")))
		Expect(role(oldWorker, "worker")).NotTo(Equal(role(newWorker, "worker")))
		Expect(gang(oldLeader, "leader")).NotTo(Equal(gang(newLeader, "leader")))
		Expect(gang(oldLeader, "leader")).To(Equal(gang(oldWorker, "worker")))
		Expect(gang(newLeader, "leader")).To(Equal(gang(newWorker, "worker")))
	})

	It("splits LeaderWorkerSet groups of one revision", func() {
		Expect(gang(lws("0", "0", "2308c767"), "leader")).NotTo(Equal(gang(lws("1", "0", "5255fba5"), "leader")))
	})

	It("keys single-node pods by PodCliqueSet replica, or 0 without Grove", func() {
		Expect(role(pod(map[string]string{"grove.io/podcliqueset-replica-index": "1"}), "component")).To(Equal("1"))
		Expect(role(pod(nil), "component")).To(Equal("0"))
	})

	It("keys single-node pods of a forced scaling group by scaling group replica", func() {
		forced := func(replica string) *resource.PodQuerier { return grove(replica, "decode") }
		Expect(role(forced("0"), "component")).To(Equal("0"))
		Expect(role(forced("1"), "component")).To(Equal("1"))
	})

	DescribeTable("tells Grove roles apart when the component name ends in a role suffix",
		func(component, clique, want string) {
			p := pod(map[string]string{
				"nvidia.com/dynamo-component":                  component,
				"grove.io/podcliquescalinggroup":               "graph-0-" + strings.ToLower(component),
				"grove.io/podcliquescalinggroup-replica-index": "0",
				"grove.io/podclique":                           "graph-0-" + strings.ToLower(component) + "-0-" + clique,
			})
			for _, name := range []string{"component", "leader", "worker"} {
				matches, err := p.MatchesComponentType(ctx, child(name).PodSelector.ComponentTypeSelector)
				Expect(err).NotTo(HaveOccurred())
				Expect(matches).To(Equal(name == want), name)
			}
		},
		Entry("forced single-node -wkr", "decode-wkr", "decode-wkr", "component"),
		Entry("forced single-node -wkr with a number", "decode-wkr-1", "decode-wkr-1", "component"),
		Entry("forced single-node -ldr", "decode-ldr", "decode-ldr", "component"),
		Entry("multinode -wkr leader", "decode-wkr", "decode-wkr-ldr", "leader"),
		Entry("multinode -ldr worker", "decode-ldr", "decode-ldr-wkr", "worker"),
		Entry("multinode ranked worker", "decode", "decode-wkr-1", "worker"),
		Entry("multinode mixed-case leader", "Decode", "decode-ldr", "leader"),
	)

	DescribeTable("reads the single-node minimum",
		func(fields map[string]any, want int32) {
			component := map[string]any{"name": "decode", "type": "decode", "replicas": int64(3)}
			for k, v := range fields {
				component[k] = v
			}
			factory := resource.NewComponentFactoryFromObject(karta, &unstructured.Unstructured{Object: map[string]any{
				"spec": map[string]any{"components": []any{component}},
			}})
			c, err := factory.GetComponent("component")
			Expect(err).NotTo(HaveOccurred())
			scales, err := c.GetScale(ctx)
			Expect(err).NotTo(HaveOccurred())
			Expect(scales["decode"].MinReplicas).To(HaveValue(Equal(want)))
		},
		Entry("from a forced scaling group override", map[string]any{
			"experimental":     map[string]any{"grove": map[string]any{"forceScalingGroup": true}},
			"providerOverride": map[string]any{"value": map[string]any{"minAvailable": int64(2)}},
		}, int32(2)),
		Entry("from a PodClique override", map[string]any{
			"providerOverride": map[string]any{"value": map[string]any{"spec": map[string]any{"minAvailable": int64(2)}}},
		}, int32(2)),
		Entry("from the component", map[string]any{"minAvailable": int64(2)}, int32(2)),
	)

	It("keys Grove pods by scaling group replica", func() {
		Expect(role(grove("0", "decode-ldr"), "leader")).To(Equal("0"))
		Expect(role(grove("1", "decode-wkr"), "worker")).To(Equal("1"))
		Expect(gang(grove("0", "decode-ldr"), "leader")).To(Equal(gang(grove("0", "decode-wkr"), "worker")))
		Expect(gang(grove("0", "decode-ldr"), "leader")).NotTo(Equal(gang(grove("1", "decode-ldr"), "leader")))
	})
})
