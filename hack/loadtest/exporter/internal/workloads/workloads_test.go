// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package workloads

import (
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func TestRenderEveryKind(t *testing.T) {
	wantKind := map[string]string{
		"web": "Deployment", "batch": "Job", "train": "JobSet", "serve": "LeaderWorkerSet", "solo": "Pod",
	}
	for _, kind := range Kinds {
		t.Run(kind.Prefix, func(t *testing.T) {
			obj, err := kind.Render("karta-load-3", kind.Name(7), 4, "registry.k8s.io/pause:3.10")
			if err != nil {
				t.Fatalf("Render: %v", err)
			}
			if obj.GetKind() != wantKind[kind.Prefix] {
				t.Errorf("kind = %q, want %q", obj.GetKind(), wantKind[kind.Prefix])
			}
			if obj.GetName() != kind.Prefix+"-7" || obj.GetNamespace() != "karta-load-3" {
				t.Errorf("object = %s/%s", obj.GetNamespace(), obj.GetName())
			}
			if obj.GetLabels()[RootLabel] != "true" {
				t.Errorf("missing %s label", RootLabel)
			}
			if obj.GetAPIVersion() != kind.Resource.GroupVersion().String() {
				t.Errorf("apiVersion = %q, want %q", obj.GetAPIVersion(), kind.Resource.GroupVersion())
			}
		})
	}
}

func TestRenderDeploymentSelectorFollowsName(t *testing.T) {
	obj, err := Deployment.Render("karta-load-0", ChurnName("web-3", 2), 4, "pause")
	if err != nil {
		t.Fatal(err)
	}
	selector, _, _ := unstructured.NestedString(obj.Object, "spec", "selector", "matchLabels", "app")
	template, _, _ := unstructured.NestedString(obj.Object, "spec", "template", "metadata", "labels", "app")
	replicas, _, _ := unstructured.NestedInt64(obj.Object, "spec", "replicas")
	if selector != "web-3-c2" || template != "web-3-c2" || replicas != 4 {
		t.Fatalf("selector %q, template label %q, replicas %d", selector, template, replicas)
	}
}

func TestChurnName(t *testing.T) {
	tests := map[string]struct {
		name  string
		cycle int
		want  string
	}{
		"first copy":       {"web-3", 1, "web-3-c1"},
		"copy of a copy":   {"web-3-c1", 2, "web-3-c2"},
		"two-digit cycle":  {"train-12-c9", 10, "train-12-c10"},
		"no false suffix":  {"solo-c", 1, "solo-c-c1"},
		"number not cycle": {"batch-14", 3, "batch-14-c3"},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			if got := ChurnName(tc.name, tc.cycle); got != tc.want {
				t.Fatalf("ChurnName(%q, %d) = %q, want %q", tc.name, tc.cycle, got, tc.want)
			}
		})
	}
}

func TestIsLoadNamespace(t *testing.T) {
	for name, want := range map[string]bool{
		"karta-load-0":    true,
		"karta-load-299":  true,
		"karta-load-":     false,
		"karta-load-x":    false,
		"karta-system":    false,
		"my-karta-load-1": false,
	} {
		if got := IsLoadNamespace(name); got != want {
			t.Errorf("IsLoadNamespace(%q) = %v, want %v", name, got, want)
		}
	}
}
