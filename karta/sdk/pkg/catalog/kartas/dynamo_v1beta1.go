// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package kartas

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"

	v1alpha1 "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
)

const (
	// LPX components produce no pods of their own through this graph, so they are not modeled.
	dynamoV1beta1SingleNode = `.spec.components[]? | select(.multinode == null and .type != "lpx")`
	dynamoV1beta1Multinode  = `.spec.components[]? | select(.multinode != null and .type != "lpx")`

	// The pod's role inside a multinode component. LeaderWorkerSet marks the leader as
	// worker-index 0. Grove names the leader clique after the component with an -ldr suffix,
	// and the worker cliques with -wkr, optionally followed by a rank. The component name is
	// part of the match because a forced single-node scaling group names its clique after the
	// component alone, and that name can itself end in -ldr or -wkr.
	dynamoV1beta1RoleKey = `((.metadata.labels["nvidia.com/dynamo-component"] // "") | ascii_downcase) as $component | if .metadata.labels["leaderworkerset.sigs.k8s.io/worker-index"] != null then ` +
		`(if .metadata.labels["leaderworkerset.sigs.k8s.io/worker-index"] == "0" then "leader" else "worker" end) ` +
		`elif .metadata.labels["grove.io/podcliquescalinggroup"] != null and ((.metadata.labels["grove.io/podclique"] // "") | endswith($component + "-ldr")) then "leader" ` +
		`elif .metadata.labels["grove.io/podcliquescalinggroup"] != null and ((.metadata.labels["grove.io/podclique"] // "") | endswith($component + "-wkr") or (sub("-[0-9]+$"; "") | endswith($component + "-wkr"))) then "worker" ` +
		`else "main" end`

	dynamoV1beta1ComponentID = `.metadata.labels["nvidia.com/dynamo-component"]`

	// A DisaggregatedSet rollout runs one LeaderWorkerSet per revision side by side, and each
	// numbers its groups from 0, so group-index repeats across revisions. LeaderWorkerSet
	// sets group-key to a hash unique to each group.
	dynamoV1beta1ReplicaKey = `.metadata.labels["grove.io/podcliquescalinggroup-replica-index"] // .metadata.labels["leaderworkerset.sigs.k8s.io/group-key"]`

	// Single-node Grove pods belong to a scaling group only when the component forces one, and
	// always to a PodCliqueSet. Deployment pods carry neither label, and a missing replica key
	// is an error, so they fall back to "0".
	dynamoV1beta1SingleNodeReplicaKey = `.metadata.labels["grove.io/podcliquescalinggroup-replica-index"] // .metadata.labels["grove.io/podcliqueset-replica-index"] // "0"`

	// The controller writes state=failed for any reconcile error and clears it on the next
	// good reconcile, so failed reads Degraded. These Ready reasons mark a stored
	// configuration the controller never fixes by itself. Operators before the classified
	// reasons report a multinode graph without Grove or LeaderWorkerSet only in the message.
	dynamoV1beta1PermanentFailure = `[.status.conditions // [] | .[] | select(.type == "Ready" and .status == "False" and ` +
		`(((.reason // "") | IN("unsupported_workload_provider", "selected_workload_provider_unavailable", "UnsupportedComponent", ` +
		`"lpx_disabled", "no_multinode_orchestrator_available", "disaggregated_set_intent_unsupported")) ` +
		`or ((.message // "") | contains("no multinode orchestrator available"))))] | length > 0`
)

// DynamoV1beta1 returns the built-in Karta for the DynamoGraphDeployment
// workload (nvidia.com/v1beta1).
func DynamoV1beta1() *v1alpha1.Karta {
	groupBy := []string{
		`.metadata.labels["nvidia.com/dynamo-graph-deployment-name"]`,
		dynamoV1beta1ComponentID,
		dynamoV1beta1ReplicaKey + ` // "0"`,
	}
	return &v1alpha1.Karta{
		TypeMeta:   metav1.TypeMeta{APIVersion: "run.ai/v1alpha1", Kind: "Karta"},
		ObjectMeta: metav1.ObjectMeta{Name: "nvidia-com-dynamographdeployment-v1beta1"},
		Spec: v1alpha1.KartaSpec{
			StructureDefinition: v1alpha1.StructureDefinition{
				RootComponent: v1alpha1.ComponentDefinition{
					Name: "dynamographdeployment",
					Kind: &v1alpha1.GroupVersionKind{Group: "nvidia.com", Version: "v1beta1", Kind: "DynamoGraphDeployment"},
					StatusDefinition: &v1alpha1.StatusDefinition{
						PhaseDefinition: &v1alpha1.PhaseDefinition{Path: ".status.state"},
						ConditionsDefinition: &v1alpha1.ConditionsDefinition{
							Path:             ".status.conditions",
							TypeFieldName:    "type",
							StatusFieldName:  "status",
							MessageFieldName: ptr.To("message"),
							ReasonFieldName:  ptr.To("reason"),
						},
						StatusMappings: v1alpha1.StatusMappings{
							Initializing: []v1alpha1.StatusMatcher{
								{ByPhase: "initializing"},
								{ByPhase: "pending"},
								// A spec change the controller has not reconciled yet keeps the old successful state.
								{ByPhase: "successful", ByExpression: &v1alpha1.ExpressionMatcher{
									Expression:     "(.status.observedGeneration // 0) != (.metadata.generation // 0)",
									ExpectedResult: "true",
								}},
							},
							Running: []v1alpha1.StatusMatcher{
								{ByPhase: "successful", ByExpression: &v1alpha1.ExpressionMatcher{
									Expression:     "(.status.observedGeneration // 0) == (.metadata.generation // 0)",
									ExpectedResult: "true",
								}},
							},
							Degraded: []v1alpha1.StatusMatcher{
								{ByPhase: "failed", ByExpression: &v1alpha1.ExpressionMatcher{
									Expression:     dynamoV1beta1PermanentFailure,
									ExpectedResult: "false",
								}},
							},
							Failed: []v1alpha1.StatusMatcher{
								{ByPhase: "failed", ByExpression: &v1alpha1.ExpressionMatcher{
									Expression:     dynamoV1beta1PermanentFailure,
									ExpectedResult: "true",
								}},
							},
						},
					},
				},
				ChildComponents: []v1alpha1.ComponentDefinition{
					{
						Name:           "component",
						OwnerRef:       ptr.To("dynamographdeployment"),
						InstanceIdPath: ptr.To(dynamoV1beta1SingleNode + " | .name"),
						SpecDefinition: &v1alpha1.SpecDefinition{
							PodTemplateSpecPath: ptr.To(dynamoV1beta1SingleNode + " | .podTemplate"),
						},
						ScaleDefinition: &v1alpha1.ScaleDefinition{
							ReplicasPath: ptr.To(dynamoV1beta1SingleNode + " | .replicas"),
							// Grove takes the minimum at value for a forced scaling group, at value.spec for a PodClique.
							MinReplicasPath: ptr.To(dynamoV1beta1SingleNode + " | .providerOverride.value.minAvailable // .providerOverride.value.spec.minAvailable // .minAvailable"),
						},
						PodSelector: &v1alpha1.PodSelector{
							ComponentTypeSelector:     &v1alpha1.ComponentTypeSelector{KeyPath: dynamoV1beta1RoleKey, Value: ptr.To("main")},
							ComponentInstanceSelector: &v1alpha1.ComponentInstanceSelector{IdPath: dynamoV1beta1ComponentID},
							ReplicaSelector:           &v1alpha1.ReplicaSelector{KeyPath: dynamoV1beta1SingleNodeReplicaKey},
						},
					},
					// Leader and worker sit directly under the root: under a shared multi-instance
					// parent, each would extract the cross product of both instance lists.
					{
						Name:           "leader",
						OwnerRef:       ptr.To("dynamographdeployment"),
						InstanceIdPath: ptr.To(dynamoV1beta1Multinode + " | .name"),
						SpecDefinition: &v1alpha1.SpecDefinition{
							PodTemplateSpecPath: ptr.To(dynamoV1beta1Multinode + ` | ((.roles[]? | select(.name == "leader") | .podTemplate) // .podTemplate)`),
						},
						ScaleDefinition: &v1alpha1.ScaleDefinition{
							ReplicasPath:    ptr.To(dynamoV1beta1Multinode + " | .replicas"),
							MinReplicasPath: ptr.To(dynamoV1beta1Multinode + " | .providerOverride.value.minAvailable // .minAvailable"),
						},
						PodSelector: &v1alpha1.PodSelector{
							ComponentTypeSelector:     &v1alpha1.ComponentTypeSelector{KeyPath: dynamoV1beta1RoleKey, Value: ptr.To("leader")},
							ComponentInstanceSelector: &v1alpha1.ComponentInstanceSelector{IdPath: dynamoV1beta1ComponentID},
							ReplicaSelector:           &v1alpha1.ReplicaSelector{KeyPath: dynamoV1beta1ReplicaKey},
						},
					},
					{
						Name:           "worker",
						OwnerRef:       ptr.To("dynamographdeployment"),
						InstanceIdPath: ptr.To(dynamoV1beta1Multinode + " | .name"),
						SpecDefinition: &v1alpha1.SpecDefinition{
							PodTemplateSpecPath: ptr.To(dynamoV1beta1Multinode + ` | ((.roles[]? | select(.name == "worker") | .podTemplate) // .podTemplate)`),
						},
						// Read-only formulas: a multinode replica is one leader and nodeCount - 1 workers.
						ScaleDefinition: &v1alpha1.ScaleDefinition{
							ReplicasPath: ptr.To(dynamoV1beta1Multinode + " | (.replicas // 1) * ((.multinode.nodeCount // 2) - 1)"),
							MinReplicasPath: ptr.To(dynamoV1beta1Multinode + " | (.providerOverride.value.minAvailable // .minAvailable) as $m" +
								" | if $m == null then null else $m * ((.multinode.nodeCount // 2) - 1) end"),
						},
						PodSelector: &v1alpha1.PodSelector{
							ComponentTypeSelector:     &v1alpha1.ComponentTypeSelector{KeyPath: dynamoV1beta1RoleKey, Value: ptr.To("worker")},
							ComponentInstanceSelector: &v1alpha1.ComponentInstanceSelector{IdPath: dynamoV1beta1ComponentID},
							ReplicaSelector:           &v1alpha1.ReplicaSelector{KeyPath: dynamoV1beta1ReplicaKey},
						},
					},
				},
				// The owner chain depends on the provider: Grove (PodCliqueSet, PodCliqueScalingGroup,
				// PodClique) or per-component DynamoComponentDeployments (Deployment or LeaderWorkerSet).
				AdditionalChildKinds: []v1alpha1.GroupVersionKind{
					{Group: "nvidia.com", Version: "v1beta1", Kind: "DynamoComponentDeployment"},
					{Group: "nvidia.com", Version: "v1alpha1", Kind: "DynamoGraphDeploymentScalingAdapter"},
					{Group: "grove.io", Version: "v1alpha1", Kind: "PodCliqueSet"},
					{Group: "grove.io", Version: "v1alpha1", Kind: "PodClique"},
					{Group: "grove.io", Version: "v1alpha1", Kind: "PodCliqueScalingGroup"},
					{Group: "scheduler.grove.io", Version: "v1alpha1", Kind: "PodGang"},
					{Group: "apps", Version: "v1", Kind: "Deployment"},
					{Group: "apps", Version: "v1", Kind: "ReplicaSet"},
					{Group: "apps", Version: "v1", Kind: "StatefulSet"},
					{Group: "leaderworkerset.x-k8s.io", Version: "v1", Kind: "LeaderWorkerSet"},
					{Group: "disaggregatedset.x-k8s.io", Version: "v1", Kind: "DisaggregatedSet"},
					{Group: "", Version: "v1", Kind: "Service"},
				},
			},
			// One gang per multinode replica: a leader and its workers start together.
			Instructions: v1alpha1.OptimizationInstructions{
				GangScheduling: &v1alpha1.GangSchedulingInstruction{
					PodGroups: []v1alpha1.PodGroupDefinition{{
						Name: "multinode",
						Members: []v1alpha1.PodGroupMemberDefinition{
							{ComponentName: "leader", GroupByKeyPaths: groupBy},
							{ComponentName: "worker", GroupByKeyPaths: groupBy},
						},
					}},
				},
			},
		},
	}
}
