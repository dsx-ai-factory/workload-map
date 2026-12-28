// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

//go:build js && wasm

package main

import (
	"encoding/json"
	"syscall/js"
	"testing"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/test/types"
)

func mustMarshalJSON(t *testing.T, value any) string {
	t.Helper()
	jsonBytes, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("failed to marshal %T: %v", value, err)
	}
	return string(jsonBytes)
}

func TestJSBuildTree(t *testing.T) {
	definitionJSON := mustMarshalJSON(t, types.ReactorKarta())
	workloadJSON := mustMarshalJSON(t, types.NewReactorObject())

	resultEnvelope := jsBuildTree(js.Value{}, []js.Value{js.ValueOf(definitionJSON), js.ValueOf(workloadJSON)}).(js.Value)
	if !resultEnvelope.Get("error").IsNull() {
		t.Fatalf("unexpected error: %s", resultEnvelope.Get("error").String())
	}

	var workloadTree struct {
		Status   *struct{ Phases []string }
		Children []struct{ Name string }
	}
	if err := json.Unmarshal([]byte(resultEnvelope.Get("data").String()), &workloadTree); err != nil {
		t.Fatalf("failed to unmarshal tree: %v", err)
	}
	if workloadTree.Status == nil || len(workloadTree.Status.Phases) != 1 || workloadTree.Status.Phases[0] != "Running" {
		t.Fatalf("expected Status.Phases = [Running], got %#v", workloadTree.Status)
	}
	if len(workloadTree.Children) != 1 || workloadTree.Children[0].Name != "service" {
		t.Fatalf("expected a single %q component, got %#v", "service", workloadTree.Children)
	}
}

func TestJSBuildTreeRejectsWrongArgumentCount(t *testing.T) {
	resultEnvelope := jsBuildTree(js.Value{}, []js.Value{js.ValueOf("{}")}).(js.Value)

	if resultEnvelope.Get("error").IsNull() {
		t.Fatal("expected an error for a missing argument")
	}
}

func TestJSAttributePods(t *testing.T) {
	definition := types.ReactorKarta()
	selector := definition.Spec.StructureDefinition.ChildComponents[0].PodSelector
	selector.ComponentTypeSelector.KeyPath = `.metadata.labels["service-name"]`
	selector.ComponentInstanceSelector.IdPath = `.metadata.labels["service-name"]`
	definitionJSON := mustMarshalJSON(t, definition)

	treeEnvelope := jsBuildTree(js.Value{}, []js.Value{
		js.ValueOf(definitionJSON), js.ValueOf(mustMarshalJSON(t, types.NewReactorObject())),
	}).(js.Value)
	if !treeEnvelope.Get("error").IsNull() {
		t.Fatalf("unexpected error: %s", treeEnvelope.Get("error").String())
	}
	treeJSON := treeEnvelope.Get("data").String()

	podsJSON := `[{"metadata":{"name":"api-0","namespace":"default","labels":{"service-name":"api"}},` +
		`"status":{"conditions":[{"type":"Ready","status":"True"}]}}]`
	resultEnvelope := jsAttributePods(js.Value{}, []js.Value{
		js.ValueOf(definitionJSON), js.ValueOf(treeJSON), js.ValueOf(podsJSON),
	}).(js.Value)
	if !resultEnvelope.Get("error").IsNull() {
		t.Fatalf("unexpected error: %s", resultEnvelope.Get("error").String())
	}

	var attribution struct {
		Pods         []struct{ Name, Component string }
		Unattributed []struct{ Name string }
	}
	if err := json.Unmarshal([]byte(resultEnvelope.Get("data").String()), &attribution); err != nil {
		t.Fatalf("failed to unmarshal attribution: %v", err)
	}
	if len(attribution.Pods) != 1 || attribution.Pods[0].Name != "api-0" || attribution.Pods[0].Component != "service" {
		t.Fatalf("expected api-0 attributed to service, got %#v", attribution.Pods)
	}
	if len(attribution.Unattributed) != 0 {
		t.Fatalf("expected no unattributed pods, got %#v", attribution.Unattributed)
	}
}

func TestJSAttributePodsRejectsWrongArgumentCount(t *testing.T) {
	resultEnvelope := jsAttributePods(js.Value{}, []js.Value{js.ValueOf("{}")}).(js.Value)

	if resultEnvelope.Get("error").IsNull() {
		t.Fatal("expected an error for missing arguments")
	}
}

func TestRecoverableTurnsAPanicIntoAnErrorEnvelope(t *testing.T) {
	export := recoverable(func(js.Value, []js.Value) any { panic("boom") })

	resultEnvelope := export(js.Value{}, nil).(js.Value)

	if got := resultEnvelope.Get("error").String(); got != "panic: boom" {
		t.Fatalf("expected the panic as the error, got %q", got)
	}
	if !resultEnvelope.Get("data").IsNull() {
		t.Fatal("expected no data after a panic")
	}
}

func TestJSListCatalog(t *testing.T) {
	resultEnvelope := jsListCatalog(js.Value{}, nil).(js.Value)
	if !resultEnvelope.Get("error").IsNull() {
		t.Fatalf("unexpected error: %s", resultEnvelope.Get("error").String())
	}

	var catalogDefinitions []map[string]any
	if err := json.Unmarshal([]byte(resultEnvelope.Get("data").String()), &catalogDefinitions); err != nil {
		t.Fatalf("failed to unmarshal catalog: %v", err)
	}
	if len(catalogDefinitions) == 0 {
		t.Fatal("expected the embedded catalog to be non-empty")
	}
}
