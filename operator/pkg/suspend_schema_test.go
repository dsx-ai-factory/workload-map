// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package pkg

import (
	"encoding/json"
	"os"
	"slices"
	"testing"

	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
)

func TestKartaSuspendOnlySchema(t *testing.T) {
	data, err := os.ReadFile("../../charts/karta/crds/run.ai_kartas.yaml")
	if err != nil {
		t.Fatal(err)
	}
	jsonData, err := utilyaml.ToJSON(data)
	if err != nil {
		t.Fatal(err)
	}
	var crd apiextensionsv1.CustomResourceDefinition
	if err := json.Unmarshal(jsonData, &crd); err != nil {
		t.Fatal(err)
	}
	if len(crd.Spec.Versions) == 0 {
		t.Fatal("Karta CRD has no versions")
	}
	for _, version := range crd.Spec.Versions {
		structure := version.Schema.OpenAPIV3Schema.Properties["spec"].Properties["structureDefinition"]
		schemas := map[string]apiextensionsv1.JSONSchemaProps{
			"root":  structure.Properties["rootComponent"].Properties["suspendDefinition"],
			"child": structure.Properties["childComponents"].Items.Schema.Properties["suspendDefinition"],
		}
		for name, schema := range schemas {
			t.Run(version.Name+"/"+name, func(t *testing.T) {
				resume, exists := schema.Properties["resumeActions"]
				if !exists || resume.Type != "array" {
					t.Fatal("resumeActions must remain an array")
				}
				if slices.Contains(schema.Required, "resumeActions") || (resume.MinItems != nil && *resume.MinItems > 0) {
					t.Fatal("resumeActions must allow omission and an empty list")
				}
				suspend := schema.Properties["suspendActions"]
				if !slices.Contains(schema.Required, "suspendActions") || suspend.MinItems == nil || *suspend.MinItems != 1 {
					t.Fatal("suspendActions must remain required and nonempty")
				}
				for _, actions := range []apiextensionsv1.JSONSchemaProps{suspend, resume} {
					if actions.Items == nil || actions.Items.Schema == nil ||
						!slices.Contains(actions.Items.Schema.Required, "path") || !slices.Contains(actions.Items.Schema.Required, "value") {
						t.Fatal("actions must still require path and value")
					}
				}
			})
		}
	}
}
