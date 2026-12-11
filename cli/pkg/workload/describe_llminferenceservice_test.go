// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package workload

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/definitions"
)

func TestDescribeLLMInferenceServiceOptionalComponents(t *testing.T) {
	const componentLabel = "app.kubernetes.io/component"
	for _, version := range []string{"v1alpha1", "v1alpha2"} {
		t.Run(version, func(t *testing.T) {
			template := func() map[string]any {
				return map[string]any{
					"containers": []any{map[string]any{
						"name":      "inference",
						"resources": map[string]any{"requests": map[string]any{"nvidia.com/gpu": "1"}},
					}},
				}
			}
			for _, tc := range []struct {
				name          string
				worker        bool
				prefill       bool
				prefillWorker bool
				wantLabels    map[string]string
			}{
				{"single-node", false, false, false, map[string]string{
					"main": "llminferenceservice-workload",
				}},
				{"single-node with prefill", false, true, false, map[string]string{
					"main":    "llminferenceservice-workload",
					"prefill": "llminferenceservice-workload-prefill",
				}},
				{"multi-node decode without prefill", true, false, false, map[string]string{
					"leader": "llminferenceservice-workload-leader",
					"worker": "llminferenceservice-workload-worker",
				}},
				{"single-node decode with multi-node prefill", false, true, true, map[string]string{
					"main":           "llminferenceservice-workload",
					"prefill-leader": "llminferenceservice-workload-leader-prefill",
					"prefill-worker": "llminferenceservice-workload-worker-prefill",
				}},
				{"multi-node decode with single-node prefill", true, true, false, map[string]string{
					"leader":  "llminferenceservice-workload-leader",
					"worker":  "llminferenceservice-workload-worker",
					"prefill": "llminferenceservice-workload-prefill",
				}},
				{"multi-node with multi-node prefill", true, true, true, map[string]string{
					"leader":         "llminferenceservice-workload-leader",
					"worker":         "llminferenceservice-workload-worker",
					"prefill-leader": "llminferenceservice-workload-leader-prefill",
					"prefill-worker": "llminferenceservice-workload-worker-prefill",
				}},
			} {
				t.Run(tc.name, func(t *testing.T) {
					spec := map[string]any{"replicas": int64(1), "template": template()}
					if tc.worker {
						spec["worker"] = template()
					}
					if tc.prefill {
						prefill := map[string]any{"replicas": int64(1), "template": template()}
						if tc.prefillWorker {
							prefill["worker"] = template()
						}
						spec["prefill"] = prefill
					}
					obj := &unstructured.Unstructured{Object: map[string]any{
						"apiVersion": "serving.kserve.io/" + version,
						"kind":       "LLMInferenceService",
						"metadata":   map[string]any{"name": "test-serving"},
						"spec":       spec,
					}}
					def, err := definitions.LoadCatalog(false).Resolve(obj.GroupVersionKind())
					if err != nil {
						t.Fatal(err)
					}
					var pods []corev1.Pod
					for name, label := range tc.wantLabels {
						pods = append(pods, corev1.Pod{ObjectMeta: metav1.ObjectMeta{
							Name: name + "-pod", Labels: map[string]string{componentLabel: label},
						}})
					}
					view, err := ResolveDescribe(t.Context(), obj, def, pods)
					if err != nil {
						t.Fatal(err)
					}
					for _, component := range view.Components {
						if component.Name == "router-scheduler" {
							continue
						}
						if _, ok := tc.wantLabels[component.Name]; !ok {
							t.Errorf("unexpected component %s", component.Name)
						}
					}
					for name := range tc.wantLabels {
						component := componentNamed(view.Components, name)
						if component == nil || len(component.Pods) != 1 ||
							component.Pods[0].Name != name+"-pod" ||
							component.Replicas.Desired != 1 || component.Resources.GPUs != 1 {
							t.Errorf("unexpected %s component: %+v", name, component)
						}
					}

					if !tc.worker {
						pods = append(pods, corev1.Pod{ObjectMeta: metav1.ObjectMeta{
							Name: "old-worker", Labels: map[string]string{componentLabel: "llminferenceservice-workload-worker"},
						}})
						view, err = ResolveDescribe(t.Context(), obj, def, pods)
						if err != nil {
							t.Fatal(err)
						}
						worker := componentNamed(view.Components, "worker")
						if worker == nil || worker.Replicas != (Replicas{Current: 1}) ||
							len(worker.Pods) != 1 || worker.Pods[0].Name != "old-worker" {
							t.Errorf("expected retiring worker pod with zero desired replicas, got %+v", worker)
						}
					}
				})
			}
		})
	}
}
