// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/google/cel-go/cel"
	"github.com/google/cel-go/common/types"
)

func TestPodTemplate(t *testing.T) {
	env, err := cel.NewEnv(cel.Lib(KyvernoCEL()), cel.Variable("object", cel.DynType),
		cel.Variable("role", cel.StringType), cel.Variable("instance", cel.StringType))
	if err != nil {
		t.Fatal(err)
	}
	ast, issues := env.Compile(`karta.podTemplate(object, role, instance).spec.containers.all(c, c.image.startsWith('ghcr.io/example/'))`)
	if issues.Err() != nil {
		t.Fatal(issues.Err())
	}
	program, err := env.Program(ast)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile("testdata/job.json")
	if err != nil {
		t.Fatal(err)
	}
	job := func() map[string]any {
		var object map[string]any
		if err := json.Unmarshal(data, &object); err != nil {
			t.Fatal(err)
		}
		return object
	}
	wrongKind, wrongVersion, missing := job(), job(), job()
	wrongKind["kind"] = "Job"
	wrongVersion["apiVersion"] = "kubeflow.org/v2"
	delete(missing, "spec")
	empty := job()
	empty["spec"] = map[string]any{"pytorchReplicaSpecs": map[string]any{
		"Worker": map[string]any{"template": map[string]any{"spec": map[string]any{"containers": []any{}}}},
	}}
	group := func(name, image string) any {
		return map[string]any{"groupName": name, "template": map[string]any{"spec": map[string]any{
			"containers": []any{map[string]any{"name": "ray", "image": image}},
		}}}
	}
	cluster := func(groups ...any) any {
		return map[string]any{"kind": "RayCluster", "apiVersion": "ray.io/v1",
			"spec": map[string]any{"workerGroupSpecs": groups}}
	}
	gpu := group("gpu", "ghcr.io/example/ray:v1")
	ray := cluster(group("cpu", "other.example/ray:v1"), gpu)
	groups := []any{gpu}
	for i := range maxInstances {
		groups = append(groups, group(fmt.Sprintf("cpu-%d", i), "other.example/ray:v1"))
	}
	for _, tc := range []struct {
		name           string
		object         any
		role, instance string
		want           any // nil means evaluation must fail
	}{
		{"worker only", job(), "worker", "", types.True},
		{"master outside registry", job(), "master", "", types.False},
		{"wrong kind", wrongKind, "worker", "", nil},
		{"wrong version", wrongVersion, "worker", "", nil},
		{"unknown role", job(), "unknown", "", nil},
		{"wrong instance", job(), "worker", "gpu", nil},
		{"root component", job(), "pytorchjob", "", nil},
		{"missing template", missing, "worker", "", nil},
		{"empty containers", empty, "worker", "", nil},
		{"non-object", "job", "worker", "", nil},
		{"named group", ray, "worker", "gpu", types.True},
		{"different group", ray, "worker", "cpu", types.False},
		{"missing instance", ray, "worker", "", nil},
		{"unknown instance", ray, "worker", "other", nil},
		{"duplicate group", cluster(gpu, gpu), "worker", "gpu", nil},
		{"at group limit", cluster(groups[:maxInstances]...), "worker", "gpu", types.True},
		{"too many groups", cluster(groups...), "worker", "gpu", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, _, err := program.Eval(map[string]any{"object": tc.object, "role": tc.role, "instance": tc.instance})
			if tc.want == nil {
				if err == nil || !strings.Contains(err.Error(), "karta.podTemplate") {
					t.Fatalf("expected a lookup error, got %v, %v", got, err)
				}
			} else if err != nil || got != tc.want {
				t.Fatalf("got %v, %v, want %v", got, err, tc.want)
			}
		})
	}
}

func TestInputLimits(t *testing.T) {
	cycle := map[string]any{}
	cycle["next"] = cycle
	for _, value := range []any{cycle, strings.Repeat("x", inputBudget), make([]any, inputBudget/16), []byte("data"), int64(1<<53 + 1)} {
		budget := inputBudget
		if validInput(value, maxDepth, &budget) {
			t.Errorf("accepted unsupported or oversized %T", value)
		}
	}
}
