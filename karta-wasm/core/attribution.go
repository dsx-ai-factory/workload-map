// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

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
	// Warnings lists what could not be resolved without failing the call: an
	// ancestor instance whose selector could not be evaluated for a pod. That pod
	// still counts toward the ancestor total, but toward none of its instances.
	Warnings []string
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
	// Instances counts the pods of each instance, summed across the parent
	// instances: a component under several parent instances has one entry per
	// instance key, not one per tree node. A pod names the instance of its own
	// component. For a component above it, the pod counts toward an instance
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
// matches no component selector, or no instance, is reported as unattributed
// instead of failing the call. The engine does not decide which workload a pod
// belongs to, so the caller must pass only the pods of the workload: a
// definition without a pod selector gives every pod to its single pod-owning
// component, so a pod of another workload is counted. The TypeScript
// attributePods narrows the pods first, by climbing each pod's controller
// owner chain to the workload, as the CLI does.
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

	podSelectors := map[string]*v1alpha1.PodSelector{}
	structure := definition.Spec.StructureDefinition
	for _, component := range append([]v1alpha1.ComponentDefinition{structure.RootComponent}, structure.ChildComponents...) {
		podSelectors[component.Name] = component.PodSelector
	}
	instanceSelector := func(componentName string) *v1alpha1.ComponentInstanceSelector {
		if selector := podSelectors[componentName]; selector != nil {
			return selector.ComponentInstanceSelector
		}
		return nil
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

	// instanceKeys is nil for a component with a single unkeyed instance, and empty
	// for a keyed component that has no instance in the tree.
	instanceKeys := map[string][]string{}
	for name, rollup := range rollups {
		keys := []string{}
		for _, instance := range rollup.Instances {
			if instance.InstanceKey == nil {
				keys = nil
				break
			}
			keys = append(keys, *instance.InstanceKey)
		}
		instanceKeys[name] = keys
	}

	// matchInstance returns the key of the instance the pod belongs to, or nil
	// when the component has a single unkeyed instance. The instance comes from the
	// keys in the tree and the instance selector only. The replica axis is not
	// resolved, because the tree builder does not populate ReplicaKey.
	matchInstance := func(querier *resource.PodQuerier, componentName string) (*string, error) {
		keys := instanceKeys[componentName]
		if keys == nil {
			return nil, nil
		}
		if len(keys) == 0 {
			return nil, fmt.Errorf("component %q has no instance in the tree", componentName)
		}

		key, err := querier.GetMatchingInstanceId(ctx, instanceSelector(componentName), keys)
		if err != nil {
			return nil, err
		}
		return &key, nil
	}

	attribution := &PodAttribution{
		Pods:         []AttributedPod{},
		Unattributed: []UnattributedPod{},
		Warnings:     []string{},
	}

	skip := func(name, namespace, reason string) {
		attribution.Unattributed = append(attribution.Unattributed,
			UnattributedPod{Name: name, Namespace: namespace, Reason: reason})
	}

	deadline, hasDeadline := ctx.Deadline()
	for _, rawPod := range rawPods {
		// Under js/wasm a busy call never yields to the timer that cancels ctx, so
		// the deadline is compared directly as well.
		if hasDeadline && time.Now().After(deadline) {
			return nil, fmt.Errorf("attribution stopped: %w", context.DeadlineExceeded)
		}
		if err := ctx.Err(); err != nil {
			return nil, fmt.Errorf("attribution stopped: %w", err)
		}

		var pod corev1.Pod
		if err := json.Unmarshal(rawPod, &pod); err != nil {
			// The input is valid JSON, so this is a type error. The other fields, the
			// metadata included, are still decoded.
			skip(pod.Name, pod.Namespace, fmt.Sprintf("failed to decode pod: %v", err))
			continue
		}
		querier := resource.NewPodQuerier(&pod)

		componentName, err := instructions.InferPodComponent(ctx, querier, summary)
		if err != nil {
			skip(pod.Name, pod.Namespace, err.Error())
			continue
		}
		// InferPodComponent returns the only pod-owning component without reading
		// its selector, so the selector is checked here for every pod.
		if selector := podSelectors[componentName]; selector != nil && selector.ComponentTypeSelector != nil {
			matches, err := querier.MatchesComponentType(ctx, selector.ComponentTypeSelector)
			if err != nil {
				skip(pod.Name, pod.Namespace, err.Error())
				continue
			}
			if !matches {
				skip(pod.Name, pod.Namespace, fmt.Sprintf("pod does not match the selector of component %q", componentName))
				continue
			}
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
			var key *string
			switch {
			case name == componentName:
				key = instanceKey
			case instanceSelector(name) != nil:
				var matchErr error
				key, matchErr = matchInstance(querier, name)

				// A pod of an instance the tree does not know is expected, and not worth a warning.
				var notFound resource.InstanceNotFoundError
				if matchErr != nil && !errors.As(matchErr, &notFound) {
					attribution.Warnings = append(attribution.Warnings,
						fmt.Sprintf("pod %s/%s: instance of component %q not resolved: %v", pod.Namespace, pod.Name, name, matchErr))
				}
			}
			i := slices.IndexFunc(rollup.Instances, func(instance InstanceRollup) bool {
				return ptr.Equal(instance.InstanceKey, key)
			})
			if i < 0 {
				continue
			}
			rollup.Instances[i].Total++
			if ready {
				rollup.Instances[i].Ready++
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
