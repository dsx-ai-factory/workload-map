// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package workload

import (
	"slices"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/definitions"
)

func TestDescribeStandardInferenceService(t *testing.T) {
	for _, withTransformer := range []bool{false, true} {
		name := "predictor only"
		if withTransformer {
			name = "predictor and transformer"
		}
		t.Run(name, func(t *testing.T) {
			spec := map[string]any{
				"predictor": map[string]any{
					"minReplicas": int64(1),
					"model": map[string]any{
						"resources": map[string]any{
							"requests": map[string]any{"nvidia.com/gpu": "1"},
						},
					},
				},
			}
			pods := []corev1.Pod{{ObjectMeta: metav1.ObjectMeta{
				Name: "predictor-pod", Labels: map[string]string{"component": "predictor"},
			}}}
			if withTransformer {
				spec["transformer"] = map[string]any{
					"containers":  []any{map[string]any{"name": "transformer"}},
					"minReplicas": int64(1),
				}
				pods = append(pods, corev1.Pod{ObjectMeta: metav1.ObjectMeta{
					Name: "transformer-pod", Labels: map[string]string{"component": "transformer"},
				}})
			}
			obj := &unstructured.Unstructured{Object: map[string]any{
				"apiVersion": "serving.kserve.io/v1beta1", "kind": "InferenceService",
				"metadata": map[string]any{"name": "example"},
				"spec":     spec,
				"status": map[string]any{
					"deploymentMode": "Standard",
					"conditions": []any{
						map[string]any{"type": "PredictorReady", "status": "True"},
						map[string]any{"type": "IngressReady", "status": "True"},
						map[string]any{"type": "Ready", "status": "True"},
					},
				},
			}}
			def, err := definitions.LoadCatalog(false).Resolve(obj.GroupVersionKind())
			if err != nil {
				t.Fatal(err)
			}
			view, err := ResolveDescribe(t.Context(), obj, def, pods)
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Contains(view.Phases, "Running") || view.Resources.GPUs != 1 {
				t.Fatalf("unexpected workload phases %v or GPU total %+v", view.Phases, view.Resources)
			}
			predictor := componentNamed(view.Components, "predictor")
			if predictor == nil || predictor.Resources.GPUs != 1 ||
				predictor.Replicas.Desired != 1 || predictor.Replicas.Current != 1 {
				t.Errorf("unexpected predictor: %+v", predictor)
			}
			transformer := componentNamed(view.Components, "transformer")
			if withTransformer {
				if transformer == nil || transformer.Replicas.Desired != 1 || len(transformer.Pods) != 1 ||
					transformer.Pods[0].Name != "transformer-pod" {
					t.Errorf("expected the configured transformer and its pod, got %+v", transformer)
				}
			} else if transformer != nil {
				t.Errorf("unexpected transformer: %+v", transformer)
			}
		})
	}
}
