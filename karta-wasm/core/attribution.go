// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package core

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/utils/ptr"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/instructions"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/resource"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/tree"
)

// PodAttribution is the result of matching a set of pods against a workload tree.
type PodAttribution struct {
	// Pods lists every pod that matched a component, in input order.
	Pods []AttributedPod
	// Unattributed lists the pods that matched no component or instance, in input order.
	Unattributed []UnattributedPod
	// Components holds one rollup per tree component, in tree order.
	Components []ComponentRollup
}

// AttributedPod places one pod on a node of the tree.
type AttributedPod struct {
	Name      string
	Namespace string
	Component string
	// InstanceKey is nil for single-instance components.
	InstanceKey *string
	// Phase is the pod phase, so a caller can treat finished pods apart.
	Phase string
	// Ready is false for a Succeeded or Failed pod, whose Ready condition can be stale.
	Ready bool
}

// UnattributedPod is a pod no component claimed, with the reason it was skipped.
type UnattributedPod struct {
	Name      string
	Namespace string
	Reason    string
}

// ComponentRollup counts the pods of one component.
type ComponentRollup struct {
	Name string
	// Ready and Total cover the pods of the component and of all its descendants.
	Ready int
	Total int
	// Instances counts the pods of each instance. A pod names the instance of its
	// own component. For a component above it, the pod counts toward an instance
	// only when that component declares an instance selector that matches the pod.
	Instances []InstanceRollup
}

// InstanceRollup counts the pods attributed to one instance of a component.
type InstanceRollup struct {
	// InstanceKey is nil for single-instance components.
	InstanceKey *string
	Ready       int
	Total       int
}

// AttributePods matches each pod to a component, and to an instance when the
// component has several, using the pod selectors of the definition. The tree
// supplies the component hierarchy and the known instance keys. A pod that
// matches nothing is reported as unattributed instead of failing the call.
func AttributePods(ctx context.Context, definitionJSON, treeJSON, podsJSON string) (*PodAttribution, error) {
	definition, err := DecodeDefinition(definitionJSON)
	if err != nil {
		return nil, err
	}
	if err := v1alpha1.NewKartaValidator(definition).Validate(); err != nil {
		return nil, fmt.Errorf("invalid karta: %w", err)
	}
	summary, err := instructions.NewStructureSummary(definition)
	if err != nil {
		return nil, err
	}

	var workloadTree tree.WorkloadTree
	if err := json.Unmarshal([]byte(treeJSON), &workloadTree); err != nil {
		return nil, fmt.Errorf("failed to unmarshal tree: %w", err)
	}
	var rawPods []json.RawMessage
	if err := json.Unmarshal([]byte(podsJSON), &rawPods); err != nil {
		return nil, fmt.Errorf("failed to unmarshal pods: %w", err)
	}

	instanceSelectors := map[string]*v1alpha1.ComponentInstanceSelector{}
	structure := definition.Spec.StructureDefinition
	for _, component := range append([]v1alpha1.ComponentDefinition{structure.RootComponent}, structure.ChildComponents...) {
		if component.PodSelector != nil {
			instanceSelectors[component.Name] = component.PodSelector.ComponentInstanceSelector
		}
	}

	// The tree omits the root component, which owns pods when its definition has a
	// pod spec, so it is seeded as the top ancestor of every component.
	rootName := structure.RootComponent.Name
	rollups := map[string]*ComponentRollup{rootName: {Name: rootName, Instances: []InstanceRollup{{}}}}
	parents := map[string]string{}
	order := []string{rootName}

	// A component name appears once in the definition but once per parent instance
	// in the tree, so the instance keys of every occurrence are merged.
	var walk func(components []tree.ComponentNode, parent string)
	walk = func(components []tree.ComponentNode, parent string) {
		for _, component := range components {
			rollup, seen := rollups[component.Name]
			if !seen {
				rollup = &ComponentRollup{Name: component.Name, Instances: []InstanceRollup{}}
				rollups[component.Name] = rollup
				parents[component.Name] = parent
				order = append(order, component.Name)
			}
			for _, instance := range component.Instances {
				known := slices.ContainsFunc(rollup.Instances, func(existing InstanceRollup) bool {
					return ptr.Equal(existing.InstanceKey, instance.InstanceKey)
				})
				if !known {
					rollup.Instances = append(rollup.Instances, InstanceRollup{InstanceKey: instance.InstanceKey})
				}
				walk(instance.Children, component.Name)
			}
		}
	}
	walk(workloadTree.Children, rootName)

	// matchInstance returns the key of the instance the pod belongs to, or nil
	// when the component has a single unkeyed instance. The instance comes from the
	// keys in the tree and the instance selector only. The replica axis is not
	// resolved, because the tree builder does not populate ReplicaKey.
	matchInstance := func(querier *resource.PodQuerier, componentName string) (*string, error) {
		keys := make([]string, 0, len(rollups[componentName].Instances))
		for _, instance := range rollups[componentName].Instances {
			if instance.InstanceKey == nil {
				return nil, nil
			}
			keys = append(keys, *instance.InstanceKey)
		}
		if len(keys) == 0 {
			return nil, nil
		}

		key, err := querier.GetMatchingInstanceId(ctx, instanceSelectors[componentName], keys)
		if err != nil {
			return nil, err
		}
		return &key, nil
	}

	attribution := &PodAttribution{
		Pods:         []AttributedPod{},
		Unattributed: []UnattributedPod{},
	}

	skip := func(name, namespace, reason string) {
		attribution.Unattributed = append(attribution.Unattributed,
			UnattributedPod{Name: name, Namespace: namespace, Reason: reason})
	}

	for _, rawPod := range rawPods {
		if err := ctx.Err(); err != nil {
			return nil, fmt.Errorf("attribution stopped: %w", err)
		}

		var pod corev1.Pod
		if err := json.Unmarshal(rawPod, &pod); err != nil {
			// A partial decode still fills the metadata that sits before the bad field.
			skip(pod.Name, pod.Namespace, fmt.Sprintf("failed to decode pod: %v", err))
			continue
		}
		querier := resource.NewPodQuerier(&pod)

		componentName, err := instructions.InferPodComponent(ctx, querier, summary)
		if err != nil {
			skip(pod.Name, pod.Namespace, err.Error())
			continue
		}
		if _, ok := rollups[componentName]; !ok {
			skip(pod.Name, pod.Namespace, fmt.Sprintf("component %q is not in the tree", componentName))
			continue
		}

		instanceKey, err := matchInstance(querier, componentName)
		if err != nil {
			skip(pod.Name, pod.Namespace, err.Error())
			continue
		}

		ready := isPodReady(&pod)
		for name := componentName; name != ""; name = parents[name] {
			rollup := rollups[name]
			rollup.Total++
			if ready {
				rollup.Ready++
			}

			// An ancestor instance is known only when its own selector matches the
			// pod. Otherwise the ancestor still counts the pod, but no instance does.
			key := instanceKey
			if name != componentName {
				var matchErr error
				if key, matchErr = matchInstance(querier, name); matchErr != nil {
					key = nil
				}
			}
			for i := range rollup.Instances {
				instance := &rollup.Instances[i]
				if !ptr.Equal(instance.InstanceKey, key) {
					continue
				}
				instance.Total++
				if ready {
					instance.Ready++
				}
			}
		}
		attribution.Pods = append(attribution.Pods, AttributedPod{
			Name:        pod.Name,
			Namespace:   pod.Namespace,
			Component:   componentName,
			InstanceKey: instanceKey,
			Phase:       string(pod.Status.Phase),
			Ready:       ready,
		})
	}

	for _, name := range order {
		attribution.Components = append(attribution.Components, *rollups[name])
	}
	return attribution, nil
}

func isPodReady(pod *corev1.Pod) bool {
	if pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed {
		return false
	}
	for _, condition := range pod.Status.Conditions {
		if condition.Type == corev1.PodReady {
			return condition.Status == corev1.ConditionTrue
		}
	}
	return false
}
