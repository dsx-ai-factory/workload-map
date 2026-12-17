// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package config

import (
	"maps"
	"slices"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/equality"
	sigsyaml "sigs.k8s.io/yaml"
)

// schedulingPools names the pool that a values layer sets tolerations and
// affinity for. An empty name leaves that value unset.
type schedulingPools struct{ tolerations, affinity string }

func (p schedulingPools) values() map[string]any {
	values := map[string]any{}
	if p.tolerations != "" {
		values["tolerations"] = poolTolerations(p.tolerations)
	}
	if p.affinity != "" {
		values["affinity"] = poolAffinity(p.affinity)
	}
	return values
}

func poolTolerations(pool string) []corev1.Toleration {
	if pool == "" {
		return nil
	}
	return []corev1.Toleration{{Key: "example.com/" + pool, Operator: corev1.TolerationOpExists, Effect: corev1.TaintEffectNoSchedule}}
}

func poolAffinity(pool string) *corev1.Affinity {
	if pool == "" {
		return nil
	}
	return &corev1.Affinity{NodeAffinity: &corev1.NodeAffinity{
		RequiredDuringSchedulingIgnoredDuringExecution: &corev1.NodeSelector{NodeSelectorTerms: []corev1.NodeSelectorTerm{{
			MatchExpressions: []corev1.NodeSelectorRequirement{{Key: "pool", Operator: corev1.NodeSelectorOpIn, Values: []string{pool}}},
		}}},
	}}
}

// chartPodSpecs renders the chart with the exporter enabled and returns the Pod
// spec of the operator Deployment, the exporter Deployment, and the CRD
// upgrader hook Job, keyed by "operator", "exporter", and "crd-upgrader". It
// fails when the chart renders a second workload for one of the keys, so a new
// Deployment or Job cannot silently replace one of the three.
func chartPodSpecs(t *testing.T, values []byte, extra ...string) map[string]corev1.PodSpec {
	t.Helper()
	specs := map[string]corev1.PodSpec{}
	for _, raw := range chartDocuments(t, renderExporterChart(t, string(values), extra...)) {
		var obj struct {
			Kind     string
			Metadata struct{ Name string }
			Spec     struct{ Template struct{ Spec corev1.PodSpec } }
		}
		if err := sigsyaml.Unmarshal(raw, &obj); err != nil {
			t.Fatal(err)
		}
		var workload string
		switch {
		case obj.Kind == "Deployment" && obj.Metadata.Name == "dsx-workload-exporter":
			workload = "exporter"
		case obj.Kind == "Deployment":
			workload = "operator"
		case obj.Kind == "Job":
			workload = "crd-upgrader"
		default:
			continue
		}
		if _, ok := specs[workload]; ok {
			t.Fatalf("the chart renders a second %s workload (%s %q); map it to its own key", workload, obj.Kind, obj.Metadata.Name)
		}
		specs[workload] = obj.Spec.Template.Spec
	}
	return specs
}

func TestChartSchedulingInheritsGlobalValuesOnOptIn(t *testing.T) {
	system := schedulingPools{tolerations: "system", affinity: "system"}
	operatorPool := schedulingPools{tolerations: "operator", affinity: "operator"}
	exporterPool := schedulingPools{tolerations: "exporter", affinity: "exporter"}
	var none schedulingPools

	for _, tc := range []struct {
		name                       string
		global, operator, exporter schedulingPools
		inherit                    bool
		extra                      []string
		want                       map[string]schedulingPools
	}{
		{
			name: "nothing set schedules without constraints",
			want: map[string]schedulingPools{"operator": none, "exporter": none, "crd-upgrader": none},
		},
		{
			name:    "global values reach the operator, the exporter, and the hook",
			inherit: true,
			global:  system,
			want:    map[string]schedulingPools{"operator": system, "exporter": system, "crd-upgrader": system},
		},
		{
			name:     "local values win over global",
			inherit:  true,
			global:   system,
			operator: operatorPool,
			exporter: exporterPool,
			want:     map[string]schedulingPools{"operator": operatorPool, "exporter": exporterPool, "crd-upgrader": operatorPool},
		},
		{
			name:     "a workload without a local value falls back on its own",
			inherit:  true,
			global:   system,
			exporter: exporterPool,
			want:     map[string]schedulingPools{"operator": system, "exporter": exporterPool, "crd-upgrader": system},
		},
		{
			name:     "tolerations and affinity fall back independently",
			inherit:  true,
			global:   schedulingPools{tolerations: "system"},
			operator: schedulingPools{affinity: "operator"},
			want: map[string]schedulingPools{
				"operator":     {tolerations: "system", affinity: "operator"},
				"exporter":     {tolerations: "system"},
				"crd-upgrader": {tolerations: "system", affinity: "operator"},
			},
		},
		{
			name:   "global values are ignored without the opt-in",
			global: system,
			want:   map[string]schedulingPools{"operator": none, "exporter": none, "crd-upgrader": none},
		},
		{
			name:     "local values apply without the opt-in",
			global:   system,
			exporter: exporterPool,
			want:     map[string]schedulingPools{"operator": none, "exporter": exporterPool, "crd-upgrader": none},
		},
		{
			name:     "operator values do not reach the exporter",
			operator: operatorPool,
			want:     map[string]schedulingPools{"operator": operatorPool, "exporter": none, "crd-upgrader": operatorPool},
		},
		{
			name:    "the hook falls back when the operator is disabled",
			inherit: true,
			global:  system,
			extra:   []string{"--set", "operator.enabled=false"},
			want:    map[string]schedulingPools{"exporter": system, "crd-upgrader": system},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			values := tc.operator.values()
			values["global"] = tc.global.values()
			if tc.inherit {
				values["inheritGlobalScheduling"] = true
			}
			values["exporter"] = tc.exporter.values()
			raw, err := sigsyaml.Marshal(values)
			if err != nil {
				t.Fatal(err)
			}
			specs := chartPodSpecs(t, raw, tc.extra...)
			if got, want := slices.Sorted(maps.Keys(specs)), slices.Sorted(maps.Keys(tc.want)); !slices.Equal(got, want) {
				t.Fatalf("rendered workloads = %v, want %v", got, want)
			}
			for workload, want := range tc.want {
				spec := specs[workload]
				if !equality.Semantic.DeepEqual(spec.Tolerations, poolTolerations(want.tolerations)) {
					t.Errorf("%s tolerations = %+v, want pool %q", workload, spec.Tolerations, want.tolerations)
				}
				if !equality.Semantic.DeepEqual(spec.Affinity, poolAffinity(want.affinity)) {
					t.Errorf("%s affinity = %+v, want pool %q", workload, spec.Affinity, want.affinity)
				}
			}
		})
	}
}
