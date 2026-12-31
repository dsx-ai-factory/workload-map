// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package core

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/tree"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/test/types"
)

func testPod(name string, ready bool, labels map[string]string) corev1.Pod {
	status := corev1.ConditionFalse
	if ready {
		status = corev1.ConditionTrue
	}
	return corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "default", Labels: labels},
		Status: corev1.PodStatus{
			Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: status}},
		},
	}
}

func rollupByName(t *testing.T, attribution *PodAttribution, name string) ComponentRollup {
	t.Helper()
	for _, rollup := range attribution.Components {
		if rollup.Name == name {
			return rollup
		}
	}
	t.Fatalf("no rollup for component %q in %#v", name, attribution.Components)
	return ComponentRollup{}
}

// reactorKartaWithJQSafeSelectors rewrites the fixture selectors, whose
// hyphenated label key is not valid as a bare jq path.
func reactorKartaWithJQSafeSelectors() *v1alpha1.Karta {
	definition := types.ReactorKarta()
	selector := definition.Spec.StructureDefinition.ChildComponents[0].PodSelector
	selector.ComponentTypeSelector.KeyPath = `.metadata.labels["service-name"]`
	selector.ComponentInstanceSelector.IdPath = `.metadata.labels["service-name"]`
	return definition
}

func TestAttributePodsByInstance(t *testing.T) {
	definitionJSON := mustMarshalJSON(t, reactorKartaWithJQSafeSelectors())
	workloadTree := buildTreeJSON(t, definitionJSON, types.NewReactorObject())
	pods := []corev1.Pod{
		testPod("api-0", true, map[string]string{"service-name": "api"}),
		testPod("api-1", false, map[string]string{"service-name": "api"}),
		testPod("worker-0", true, map[string]string{"service-name": "worker"}),
		testPod("stray", true, map[string]string{"app": "other"}),
		testPod("ghost-0", true, map[string]string{"service-name": "ghost"}),
	}

	attribution, err := AttributePods(context.Background(), definitionJSON,
		workloadTree, mustMarshalJSON(t, pods))
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	if len(attribution.Pods) != 3 {
		t.Fatalf("expected 3 attributed pods, got %#v, unattributed %#v", attribution.Pods, attribution.Unattributed)
	}
	if got := attribution.Pods[0]; got.Name != "api-0" || got.Component != "service" ||
		got.InstanceKey == nil || *got.InstanceKey != "api" || !got.Ready {
		t.Errorf("unexpected first pod: %#v", got)
	}
	if len(attribution.Unattributed) != 2 ||
		attribution.Unattributed[0].Name != "stray" || attribution.Unattributed[1].Name != "ghost-0" {
		t.Fatalf("expected stray and ghost-0 unattributed, got %#v", attribution.Unattributed)
	}
	for _, pod := range attribution.Unattributed {
		if pod.Reason == "" {
			t.Errorf("expected a reason for unattributed pod %q", pod.Name)
		}
	}

	service := rollupByName(t, attribution, "service")
	if service.Ready != 2 || service.Total != 3 {
		t.Errorf("expected service 2/3 ready, got %d/%d", service.Ready, service.Total)
	}
	counts := map[string][2]int{}
	for _, instance := range service.Instances {
		counts[*instance.InstanceKey] = [2]int{instance.Ready, instance.Total}
	}
	if counts["api"] != [2]int{1, 2} || counts["worker"] != [2]int{1, 1} {
		t.Errorf("unexpected instance counts: %v", counts)
	}
}

func TestAttributePodsRollsUpToAncestors(t *testing.T) {
	definitionJSON := mustMarshalJSON(t, types.MilvusKarta())
	workloadTree := buildTreeJSON(t, definitionJSON, types.NewMilvusObject())
	component := func(value string) map[string]string {
		return map[string]string{"app.kubernetes.io/component": value}
	}
	pods := []corev1.Pod{
		testPod("proxy-0", true, component("proxy")),
		testPod("querynode-0", false, component("querynode")),
	}

	attribution, err := AttributePods(context.Background(), definitionJSON,
		workloadTree, mustMarshalJSON(t, pods))
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	if len(attribution.Unattributed) != 0 {
		t.Fatalf("expected every pod attributed, got %#v", attribution.Unattributed)
	}
	proxy := rollupByName(t, attribution, "proxy")
	if proxy.Ready != 1 || proxy.Total != 1 {
		t.Errorf("expected proxy 1/1, got %d/%d", proxy.Ready, proxy.Total)
	}
	if len(proxy.Instances) != 1 || proxy.Instances[0].InstanceKey != nil {
		t.Errorf("expected a single unkeyed instance, got %#v", proxy.Instances)
	}
	queryNode := rollupByName(t, attribution, "querynode")
	if queryNode.Ready != 0 || queryNode.Total != 1 {
		t.Errorf("expected queryNode 0/1, got %d/%d", queryNode.Ready, queryNode.Total)
	}
}

func TestAttributePodsWithoutPods(t *testing.T) {
	definitionJSON := mustMarshalJSON(t, types.ReactorKarta())
	workloadTree := buildTreeJSON(t, definitionJSON, types.NewReactorObject())

	attribution, err := AttributePods(context.Background(), definitionJSON, workloadTree, "[]")
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}
	if attribution.Pods == nil || attribution.Unattributed == nil {
		t.Error("expected empty slices, not nil, so the JSON carries arrays")
	}
	if service := rollupByName(t, attribution, "service"); service.Total != 0 || len(service.Instances) == 0 {
		t.Errorf("expected zero counts with the instances still listed, got %#v", service)
	}
}

func TestAttributePodsRejectsInvalidInput(t *testing.T) {
	definitionJSON := mustMarshalJSON(t, types.ReactorKarta())
	for name, arguments := range map[string][3]string{
		"definition":         {"not json", "{}", "[]"},
		"tree":               {definitionJSON, "not json", "[]"},
		"pods":               {definitionJSON, "{}", "not json"},
		"invalid definition": {"{}", `{"Children":[]}`, "[]"},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := AttributePods(context.Background(), arguments[0], arguments[1], arguments[2]); err == nil {
				t.Fatal("expected an error")
			}
		})
	}
}

func rootStatusDefinition() *v1alpha1.StatusDefinition {
	return &v1alpha1.StatusDefinition{
		PhaseDefinition: &v1alpha1.PhaseDefinition{Path: ".status.phase"},
		StatusMappings: v1alpha1.StatusMappings{
			Running: []v1alpha1.StatusMatcher{{ByPhase: "running"}},
		},
	}
}

func roleSelector(role string) *v1alpha1.PodSelector {
	return &v1alpha1.PodSelector{
		ComponentTypeSelector: &v1alpha1.ComponentTypeSelector{
			KeyPath: `.metadata.labels["role"]`,
			Value:   ptr.To(role),
		},
	}
}

func podSpecDefinition(path string) *v1alpha1.SpecDefinition {
	return &v1alpha1.SpecDefinition{PodSpecPath: ptr.To(path)}
}

// testKarta returns a definition whose root owns no pods, with the given children.
func testKarta(name, kind string, children ...v1alpha1.ComponentDefinition) *v1alpha1.Karta {
	return &v1alpha1.Karta{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Spec: v1alpha1.KartaSpec{StructureDefinition: v1alpha1.StructureDefinition{
			RootComponent: v1alpha1.ComponentDefinition{
				Name:             name,
				Kind:             &v1alpha1.GroupVersionKind{Group: "example.com", Version: "v1", Kind: kind},
				StatusDefinition: rootStatusDefinition(),
			},
			ChildComponents: children,
		}},
	}
}

// podChild is a component that owns pods, read from .spec.<name> and told apart by the role label.
func podChild(name, owner string) v1alpha1.ComponentDefinition {
	return v1alpha1.ComponentDefinition{
		Name:           name,
		OwnerRef:       ptr.To(owner),
		SpecDefinition: podSpecDefinition(".spec." + name),
		PodSelector:    roleSelector(name),
	}
}

// buildTreeJSON builds the tree of a workload and returns it as the JSON the export takes.
func buildTreeJSON(t *testing.T, definitionJSON string, workload any) string {
	t.Helper()
	workloadTree, err := BuildTree(context.Background(), definitionJSON, mustMarshalJSON(t, workload))
	if err != nil {
		t.Fatalf("BuildTree() error = %v", err)
	}
	return mustMarshalJSON(t, workloadTree)
}

func nestedWorkload() map[string]any {
	podSpec := map[string]any{"containers": []any{map[string]any{"name": "main", "image": "busybox"}}}
	return map[string]any{
		"apiVersion": "example.com/v1",
		"kind":       "Nested",
		"metadata":   map[string]any{"name": "nested-1", "namespace": "default"},
		"spec":       map[string]any{"leader": podSpec, "worker": podSpec},
	}
}

func TestAttributePodsRollsUpThroughIntermediateComponent(t *testing.T) {
	definition := testKarta("nested", "Nested",
		v1alpha1.ComponentDefinition{Name: "group", OwnerRef: ptr.To("nested")},
		podChild("leader", "group"), podChild("worker", "group"))
	definitionJSON := mustMarshalJSON(t, definition)
	workloadTree := buildTreeJSON(t, definitionJSON, nestedWorkload())
	pods := []corev1.Pod{
		testPod("leader-0", true, map[string]string{"role": "leader"}),
		testPod("worker-0", false, map[string]string{"role": "worker"}),
		testPod("worker-1", true, map[string]string{"role": "worker"}),
	}

	attribution, err := AttributePods(context.Background(), definitionJSON,
		workloadTree, mustMarshalJSON(t, pods))
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	group := rollupByName(t, attribution, "group")
	if group.Ready != 2 || group.Total != 3 {
		t.Errorf("expected group 2/3 from its descendants, got %d/%d", group.Ready, group.Total)
	}
	worker := rollupByName(t, attribution, "worker")
	if worker.Ready != 1 || worker.Total != 2 {
		t.Errorf("expected worker 1/2, got %d/%d", worker.Ready, worker.Total)
	}
}

func TestAttributePodsOfRootComponent(t *testing.T) {
	definition := testKarta("solo", "Solo")
	definition.Spec.StructureDefinition.RootComponent.SpecDefinition = podSpecDefinition(".spec")
	definitionJSON := mustMarshalJSON(t, definition)
	workload := map[string]any{
		"apiVersion": "example.com/v1",
		"kind":       "Solo",
		"metadata":   map[string]any{"name": "solo-1", "namespace": "default"},
		"spec":       map[string]any{"containers": []any{map[string]any{"name": "main", "image": "busybox"}}},
	}
	workloadTree := buildTreeJSON(t, definitionJSON, workload)

	attribution, err := AttributePods(context.Background(), definitionJSON, workloadTree,
		mustMarshalJSON(t, []corev1.Pod{testPod("solo-0", true, nil)}))
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	if len(attribution.Pods) != 1 || attribution.Pods[0].Component != "solo" {
		t.Fatalf("expected the pod attributed to the root component, got pods %#v, unattributed %#v",
			attribution.Pods, attribution.Unattributed)
	}
	if solo := rollupByName(t, attribution, "solo"); solo.Ready != 1 || solo.Total != 1 {
		t.Errorf("expected solo 1/1, got %d/%d", solo.Ready, solo.Total)
	}
}

func TestAttributePodsReportsInstanceMismatch(t *testing.T) {
	definitionJSON := mustMarshalJSON(t, reactorKartaWithJQSafeSelectors())
	workloadTree := buildTreeJSON(t, definitionJSON, types.NewReactorObject())

	attribution, err := AttributePods(context.Background(), definitionJSON, workloadTree,
		mustMarshalJSON(t, []corev1.Pod{testPod("ghost-0", true, map[string]string{"service-name": "ghost"})}))
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	if len(attribution.Pods) != 0 || len(attribution.Unattributed) != 1 {
		t.Fatalf("expected one unattributed pod, got pods %#v, unattributed %#v", attribution.Pods, attribution.Unattributed)
	}
	if reason := attribution.Unattributed[0].Reason; !strings.Contains(reason, "ghost") {
		t.Errorf("expected the reason to name the unmatched instance id, got %q", reason)
	}
}

func TestAttributePodsReportsComponentMissingFromTree(t *testing.T) {
	definitionJSON := mustMarshalJSON(t, reactorKartaWithJQSafeSelectors())

	attribution, err := AttributePods(context.Background(), definitionJSON, `{"Children":[]}`,
		mustMarshalJSON(t, []corev1.Pod{testPod("api-0", true, map[string]string{"service-name": "api"})}))
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	if len(attribution.Unattributed) != 1 || !strings.Contains(attribution.Unattributed[0].Reason, "not in the tree") {
		t.Fatalf("expected the pod unattributed as not in the tree, got %#v", attribution.Unattributed)
	}
}

func TestAttributePodsTreatsMissingReadyConditionAsNotReady(t *testing.T) {
	definitionJSON := mustMarshalJSON(t, reactorKartaWithJQSafeSelectors())
	workloadTree := buildTreeJSON(t, definitionJSON, types.NewReactorObject())
	pending := corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "api-0", Labels: map[string]string{"service-name": "api"}}}

	attribution, err := AttributePods(context.Background(), definitionJSON, workloadTree,
		mustMarshalJSON(t, []corev1.Pod{pending}))
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	if len(attribution.Pods) != 1 || attribution.Pods[0].Ready {
		t.Fatalf("expected one attributed pod that is not ready, got %#v", attribution.Pods)
	}
}

func TestAttributePodsMergesInstancesAcrossParentInstances(t *testing.T) {
	// The builder gives every parent instance an identical subtree today. A
	// hand-built tree pins the merge for a builder that scopes children per
	// parent, and the dedupe for a key that repeats.
	keyed := func(name string, keys ...string) tree.ComponentNode {
		node := tree.ComponentNode{Name: name}
		for _, key := range keys {
			node.Instances = append(node.Instances, tree.InstanceNode{InstanceKey: ptr.To(key)})
		}
		return node
	}
	handBuilt := tree.WorkloadTree{Children: []tree.ComponentNode{{Name: "group", Instances: []tree.InstanceNode{
		{InstanceKey: ptr.To("g1"), Children: []tree.ComponentNode{keyed("service", "api")}},
		{InstanceKey: ptr.To("g2"), Children: []tree.ComponentNode{keyed("service", "worker", "api")}},
	}}}}
	pods := []corev1.Pod{
		testPod("api-0", true, map[string]string{"service-name": "api"}),
		testPod("worker-0", true, map[string]string{"service-name": "worker"}),
	}

	attribution, err := AttributePods(context.Background(), mustMarshalJSON(t, reactorKartaWithJQSafeSelectors()),
		mustMarshalJSON(t, handBuilt), mustMarshalJSON(t, pods))
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	if len(attribution.Unattributed) != 0 {
		t.Fatalf("expected both pods attributed, got %#v", attribution.Unattributed)
	}
	var names []string
	for _, rollup := range attribution.Components {
		names = append(names, rollup.Name)
	}
	if strings.Join(names, ",") != "reactor,group,service" {
		t.Fatalf("expected the root, then tree order, got %v", names)
	}
	service := rollupByName(t, attribution, "service")
	if len(service.Instances) != 2 || *service.Instances[0].InstanceKey != "api" ||
		*service.Instances[1].InstanceKey != "worker" {
		t.Fatalf("expected the merged, deduplicated keys api,worker, got %#v", service.Instances)
	}
	if group := rollupByName(t, attribution, "group"); group.Total != 2 {
		t.Errorf("expected the group to count both pods, got %d", group.Total)
	}
}

func TestAttributePodsTreatsFinishedPodsAsNotReady(t *testing.T) {
	definitionJSON := mustMarshalJSON(t, reactorKartaWithJQSafeSelectors())
	workloadTree := buildTreeJSON(t, definitionJSON, types.NewReactorObject())
	finished := testPod("api-0", true, map[string]string{"service-name": "api"})
	finished.Status.Phase = corev1.PodSucceeded
	running := testPod("api-1", true, map[string]string{"service-name": "api"})
	running.Status.Phase = corev1.PodRunning

	attribution, err := AttributePods(context.Background(), definitionJSON, workloadTree,
		mustMarshalJSON(t, []corev1.Pod{finished, running}))
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	if len(attribution.Pods) != 2 ||
		attribution.Pods[0].Phase != "Succeeded" || attribution.Pods[0].Ready ||
		attribution.Pods[1].Phase != "Running" || !attribution.Pods[1].Ready {
		t.Fatalf("expected the Succeeded pod not ready and the Running pod ready, got %#v", attribution.Pods)
	}
}

func TestAttributePodsStopsWhenContextIsDone(t *testing.T) {
	definitionJSON := mustMarshalJSON(t, reactorKartaWithJQSafeSelectors())
	workloadTree := buildTreeJSON(t, definitionJSON, types.NewReactorObject())
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	_, err := AttributePods(ctx, definitionJSON, workloadTree,
		mustMarshalJSON(t, []corev1.Pod{testPod("api-0", true, map[string]string{"service-name": "api"})}))

	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
}

func TestAttributePodsExplainsABareHyphenatedSelector(t *testing.T) {
	// The unpatched fixture reads .metadata.labels.service-name, which jq parses
	// as a subtraction. The pod must come back unattributed with the jq error.
	definitionJSON := mustMarshalJSON(t, types.ReactorKarta())
	workloadTree := buildTreeJSON(t, definitionJSON, types.NewReactorObject())

	attribution, err := AttributePods(context.Background(), definitionJSON, workloadTree,
		mustMarshalJSON(t, []corev1.Pod{testPod("api-0", true, map[string]string{"service-name": "api"})}))
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	if len(attribution.Unattributed) != 1 || !strings.Contains(attribution.Unattributed[0].Reason, "JQ") {
		t.Fatalf("expected one unattributed pod with a JQ error reason, got %#v", attribution.Unattributed)
	}
}

func TestAttributePodsCountsKeyedAncestorInstances(t *testing.T) {
	groupSelector := &v1alpha1.PodSelector{
		ComponentInstanceSelector: &v1alpha1.ComponentInstanceSelector{IdPath: `.metadata.labels["group"]`},
	}
	definition := testKarta("grouped", "Grouped",
		v1alpha1.ComponentDefinition{Name: "group", OwnerRef: ptr.To("grouped"), InstanceIdPath: ptr.To(".spec.groups | keys[]"), PodSelector: groupSelector},
		podChild("worker", "group"))
	workload := nestedWorkload()
	workload["kind"] = "Grouped"
	workload["spec"] = map[string]any{
		"groups": map[string]any{"g1": map[string]any{}, "g2": map[string]any{}},
		"worker": map[string]any{"containers": []any{map[string]any{"name": "main", "image": "busybox"}}},
	}
	definitionJSON := mustMarshalJSON(t, definition)
	workloadTree := buildTreeJSON(t, definitionJSON, workload)
	labels := func(group string) map[string]string { return map[string]string{"role": "worker", "group": group} }
	pods := []corev1.Pod{
		testPod("g1-a", true, labels("g1")),
		testPod("g1-b", false, labels("g1")),
		testPod("g2-a", true, labels("g2")),
		// An unknown group still counts for the worker, but for no group instance.
		testPod("g3-a", true, labels("g3")),
		// No group label, so the group selector cannot be evaluated for this pod.
		testPod("no-group", true, map[string]string{"role": "worker"}),
	}

	attribution, err := AttributePods(context.Background(), definitionJSON,
		workloadTree, mustMarshalJSON(t, pods))
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	counts := map[string][2]int{}
	for _, instance := range rollupByName(t, attribution, "group").Instances {
		counts[*instance.InstanceKey] = [2]int{instance.Ready, instance.Total}
	}
	if counts["g1"] != [2]int{1, 2} || counts["g2"] != [2]int{1, 1} {
		t.Errorf("unexpected group instance counts: %v (unattributed %#v)", counts, attribution.Unattributed)
	}
	if group := rollupByName(t, attribution, "group"); group.Total != len(pods) {
		t.Errorf("expected the group component total to cover every worker pod, got %d", group.Total)
	}
	// Only the pod whose selector failed is reported. The unknown group g3 is not.
	if len(attribution.Warnings) != 1 || !strings.Contains(attribution.Warnings[0], "default/no-group") ||
		!strings.Contains(attribution.Warnings[0], `"group"`) {
		t.Errorf("expected one warning for the pod without a group label, got %q", attribution.Warnings)
	}
}

func TestAttributePodsReportsUndecodablePodAndKeepsTheRest(t *testing.T) {
	definitionJSON := mustMarshalJSON(t, reactorKartaWithJQSafeSelectors())
	workloadTree := buildTreeJSON(t, definitionJSON, types.NewReactorObject())
	good := mustMarshalJSON(t, testPod("api-0", true, map[string]string{"service-name": "api"}))
	broken := `{"metadata":{"name":"broken-0","namespace":"default"},"spec":{"containers":"not-a-list"}}`

	attribution, err := AttributePods(context.Background(), definitionJSON, workloadTree,
		"["+broken+","+good+"]")
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	if len(attribution.Pods) != 1 || attribution.Pods[0].Name != "api-0" {
		t.Fatalf("expected the readable pod attributed, got %#v", attribution.Pods)
	}
	if len(attribution.Unattributed) != 1 || attribution.Unattributed[0].Name != "broken-0" ||
		attribution.Unattributed[0].Namespace != "default" ||
		!strings.Contains(attribution.Unattributed[0].Reason, "decode") {
		t.Fatalf("expected broken-0 unattributed with a decode reason, got %#v", attribution.Unattributed)
	}
}

func TestAttributePodsChecksTheSelectorOfASingleLeaf(t *testing.T) {
	// InferPodComponent returns the only leaf without evaluating its selector,
	// so a pod from another app would otherwise be attributed to it.
	definition := testKarta("solo-leaf", "SoloLeaf", podChild("worker", "solo-leaf"))
	definitionJSON := mustMarshalJSON(t, definition)
	workload := nestedWorkload()
	workload["kind"] = "SoloLeaf"
	workloadTree := buildTreeJSON(t, definitionJSON, workload)
	pods := []corev1.Pod{
		testPod("worker-0", true, map[string]string{"role": "worker"}),
		testPod("other-0", true, map[string]string{"role": "other"}),
		testPod("unlabelled-0", true, nil),
	}

	attribution, err := AttributePods(context.Background(), definitionJSON,
		workloadTree, mustMarshalJSON(t, pods))
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	if len(attribution.Pods) != 1 || attribution.Pods[0].Name != "worker-0" {
		t.Fatalf("expected only worker-0 attributed, got %#v", attribution.Pods)
	}
	if len(attribution.Unattributed) != 2 {
		t.Fatalf("expected the two other pods unattributed, got %#v", attribution.Unattributed)
	}
	if worker := rollupByName(t, attribution, "worker"); worker.Total != 1 {
		t.Errorf("expected worker Total 1, got %d", worker.Total)
	}
}

func TestAttributePodsReportsAKeyedComponentWithNoInstances(t *testing.T) {
	definitionJSON := mustMarshalJSON(t, reactorKartaWithJQSafeSelectors())
	noInstances := tree.WorkloadTree{Children: []tree.ComponentNode{{Name: "service"}}}

	attribution, err := AttributePods(context.Background(), definitionJSON, mustMarshalJSON(t, noInstances),
		mustMarshalJSON(t, []corev1.Pod{testPod("api-0", true, map[string]string{"service-name": "api"})}))
	if err != nil {
		t.Fatalf("AttributePods() error = %v", err)
	}

	if len(attribution.Pods) != 0 || len(attribution.Unattributed) != 1 ||
		!strings.Contains(attribution.Unattributed[0].Reason, "no instance") {
		t.Fatalf("expected the pod unattributed for lack of an instance, got pods %#v, unattributed %#v",
			attribution.Pods, attribution.Unattributed)
	}
	if service := rollupByName(t, attribution, "service"); service.Total != 0 {
		t.Errorf("expected service Total 0, got %d", service.Total)
	}
}

// deadlineOnlyContext reports a deadline in the past but never sets Err, like a
// context whose timer has not run because the goroutine never yielded.
type deadlineOnlyContext struct {
	context.Context
	deadline time.Time
}

func (c deadlineOnlyContext) Deadline() (time.Time, bool) { return c.deadline, true }

func TestAttributePodsStopsWhenTheDeadlinePassedWithoutTheTimerFiring(t *testing.T) {
	definitionJSON := mustMarshalJSON(t, reactorKartaWithJQSafeSelectors())
	workloadTree := buildTreeJSON(t, definitionJSON, types.NewReactorObject())
	ctx := deadlineOnlyContext{Context: context.Background(), deadline: time.Now().Add(-time.Second)}

	_, err := AttributePods(ctx, definitionJSON, workloadTree,
		mustMarshalJSON(t, []corev1.Pod{testPod("api-0", true, map[string]string{"service-name": "api"})}))

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded, got %v", err)
	}
}
