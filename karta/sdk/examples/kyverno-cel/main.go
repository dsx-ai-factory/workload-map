// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package main exposes Karta's built-in pod templates as a Go CEL plugin.
package main

import (
	"context"
	"math"
	"time"

	"github.com/google/cel-go/cel"
	"github.com/google/cel-go/common/types"
	"github.com/google/cel-go/common/types/ref"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/jq/execution"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/resource"
)

type library struct{}

const (
	maxDepth     = 64
	inputBudget  = 1 << 20
	maxInstances = 64
)

// KyvernoCEL is the entry point looked up by the plugin loader.
func KyvernoCEL() cel.SingletonLibrary { return library{} }

func (library) LibraryName() string { return "karta" }

func (library) CompileOptions() []cel.EnvOption {
	return []cel.EnvOption{
		cel.Function("karta.podTemplate",
			cel.Overload("karta_pod_template_dyn_string_string",
				[]*cel.Type{cel.DynType, cel.StringType, cel.StringType},
				cel.MapType(cel.StringType, cel.DynType),
				cel.FunctionBinding(podTemplate))),
	}
}

func (library) ProgramOptions() []cel.ProgramOption { return nil }

func podTemplate(args ...ref.Val) ref.Val {
	object, ok := args[0].Value().(map[string]any)
	if !ok {
		return types.NewErr("karta.podTemplate requires an unstructured workload")
	}
	role, instance := string(args[1].(types.String)), string(args[2].(types.String))
	if role == "" || len(role) > 253 || len(instance) > 253 {
		return types.NewErr("karta.podTemplate received an invalid role or instance")
	}
	budget := inputBudget
	if !validInput(object, maxDepth, &budget) {
		return types.NewErr("karta.podTemplate received unsupported or oversized workload data")
	}
	workload := &unstructured.Unstructured{Object: object}
	switch {
	case workload.GetAPIVersion() == "kubeflow.org/v1" && workload.GetKind() == "PyTorchJob":
	case workload.GetAPIVersion() == "ray.io/v1" && workload.GetKind() == "RayCluster":
	default:
		return types.NewErr("karta.podTemplate does not support this workload kind or version")
	}
	definition, err := catalog.Get(workload.GroupVersionKind())
	if err != nil {
		return types.NewErr("karta.podTemplate found no catalog definition")
	}

	// All jq queries for this lookup share a deadline. Only the catalog supplies jq.
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	limit := maxInstances
	runner := execution.NewRunner(workload, &limit, nil)
	factory := resource.NewComponentFactory(definition, resource.NewAccessor(runner))
	component, err := factory.GetComponent(role)
	if err != nil || !component.HasPodDefinition() {
		return types.NewErr("karta.podTemplate found no pod template for this role")
	}
	if component.HasInstanceIdDefinition() != (instance != "") {
		return types.NewErr("karta.podTemplate received an invalid instance for this role")
	}
	templates, err := component.GetPodTemplateSpec(ctx)
	if err != nil {
		return types.NewErr("karta.podTemplate could not extract templates within the configured limits")
	}
	if component.HasInstanceIdDefinition() {
		// GetPodTemplateSpec keys the result by ID, so duplicates would hide a group.
		ids, err := component.GetInstanceIds(ctx)
		if err != nil {
			return types.NewErr("karta.podTemplate could not extract instance names within the configured limits")
		}
		if len(ids) != len(templates) {
			return types.NewErr("karta.podTemplate requires distinct instance names")
		}
	}
	template, ok := templates[instance]
	if !ok || len(template.Spec.Containers) == 0 {
		return types.NewErr("karta.podTemplate found no containers for this role and instance")
	}
	result, err := runtime.DefaultUnstructuredConverter.ToUnstructured(&template)
	if err != nil || ctx.Err() != nil {
		return types.NewErr("karta.podTemplate could not convert the template within the configured limits")
	}
	return types.DefaultTypeAdapter.NativeToValue(result)
}

// Bound work before the SDK serializes the object. Charge each value as well as
// string bytes so large arrays of small values also consume the budget.
func validInput(value any, depth int, budget *int) bool {
	*budget -= 16
	if depth < 0 || *budget < 0 {
		return false
	}
	switch v := value.(type) {
	case map[string]any:
		for key, item := range v {
			*budget -= len(key)
			if !validInput(item, depth-1, budget) {
				return false
			}
		}
	case []any:
		for _, item := range v {
			if !validInput(item, depth-1, budget) {
				return false
			}
		}
	case string:
		*budget -= len(v)
	case int64:
		// The jq runner decodes JSON numbers as float64.
		return v >= -(1<<53) && v <= 1<<53
	case float64:
		return !math.IsNaN(v) && !math.IsInf(v, 0)
	case nil, bool:
	default:
		return false
	}
	return *budget >= 0
}
