// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/cli-runtime/pkg/genericclioptions"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/definitions"
	"github.com/dsx-ai-factory/workload-map/cli/pkg/workload"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog/kartas"
)

// get -o name prints one TYPE/NAME per workload, and each token must resolve
// back to the same workload through get and describe. Commands that reject the
// format fall back to their table when it is only the default.
func TestGetOutputName(t *testing.T) {
	exampleJobSetGVK := schema.GroupVersionKind{Group: "example.com", Version: "v1alpha2", Kind: "JobSet"}
	exampleJobSet := jobSet("serve", 1)
	exampleJobSet.SetAPIVersion(exampleJobSetGVK.GroupVersion().String())

	tests := []struct {
		name    string
		objects []runtime.Object
		// shareKind adds a definition covering JobSet in a second group.
		shareKind bool
		// env is the default output from the environment.
		env      string
		args     []string
		want     []string
		wantCode int
		wantErr  string
		// wantTable is text the fallback table of describe or definitions holds.
		wantTable string
	}{
		{
			name:    "named get",
			objects: mixedNamespace(),
			args:    []string{"get", "jobset", "preprocess", "-o", "name"},
			want:    []string{"jobset.v1alpha2.jobset.x-k8s.io/preprocess"},
		},
		{
			name:    "single-type list",
			objects: []runtime.Object{jobSet("preprocess", 1), jobSet("train", 1)},
			args:    []string{"get", "jobsets", "-o", "name", "--sort-by", "name"},
			want: []string{
				"jobset.v1alpha2.jobset.x-k8s.io/preprocess",
				"jobset.v1alpha2.jobset.x-k8s.io/train",
			},
		},
		{
			name:    "every type",
			objects: mixedNamespace(),
			args:    []string{"get", "--all-types", "-o", "name", "--sort-by", "name"},
			want: []string{
				"pod/debug-shell",
				"jobset.v1alpha2.jobset.x-k8s.io/preprocess",
				"deployment.v1.apps/web",
			},
		},
		{
			name:    "core kind carries no group",
			objects: []runtime.Object{object(podGVK, "debug-shell", nil)},
			args:    []string{"get", "pod", "-o", "name"},
			want:    []string{"pod/debug-shell"},
		},
		{
			name:      "a kind shared across groups stays apart",
			objects:   []runtime.Object{jobSet("preprocess", 1), exampleJobSet},
			shareKind: true,
			args:      []string{"get", "--all-types", "-o", "name", "--sort-by", "name"},
			want: []string{
				"jobset.v1alpha2.jobset.x-k8s.io/preprocess",
				"jobset.v1alpha2.example.com/serve",
			},
		},
		{
			name: "empty result prints nothing",
			args: []string{"get", "jobset", "-o", "name"},
		},
		{
			name:    "default output from the environment",
			objects: []runtime.Object{object(appsDeploymentGVK, "web", nil)},
			env:     "name",
			args:    []string{"get", "deployment"},
			want:    []string{"deployment.v1.apps/web"},
		},
		{
			name:     "describe rejects it",
			objects:  mixedNamespace(),
			args:     []string{"describe", "jobset/preprocess", "-o", "name"},
			wantCode: ExitUsage,
			wantErr:  "must be one of table, json, yaml",
		},
		{
			name:     "definitions rejects it",
			args:     []string{"definitions", "-o", "name"},
			wantCode: ExitUsage,
			wantErr:  "must be one of table, wide, json, yaml",
		},
		{
			name:      "describe ignores a default it cannot render",
			objects:   mixedNamespace(),
			env:       "name",
			args:      []string{"describe", "jobset/preprocess"},
			wantTable: "preprocess",
		},
		{
			name:      "definitions ignores a default it cannot render",
			env:       "name",
			args:      []string{"definitions"},
			wantTable: "NAME",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			isolateConfig(t)
			t.Setenv("KARTA_OUTPUT", tc.env)
			served := map[schema.GroupVersionKind]string{}
			if tc.shareKind {
				served[exampleJobSetGVK] = "jobsets"
				other := kartas.Jobset()
				other.Name = "example-jobset"
				other.Spec.StructureDefinition.RootComponent.Kind.Group = exampleJobSetGVK.Group
				restore := loadDefinitions
				loadDefinitions = func(context.Context, genericclioptions.RESTClientGetter, bool) (*definitions.Resolver, []definitions.Warning) {
					return definitions.New([]*v1alpha1.Karta{kartas.Jobset()}, []*v1alpha1.Karta{other}), nil
				}
				t.Cleanup(func() { loadDefinitions = restore })
			}
			fakeMixedClusterServing(t, served, tc.objects...)

			out, errOut, code := runCmd(t, tc.args[0], tc.args[1:]...)
			if code != tc.wantCode {
				t.Fatalf("expected exit %d, got %d\nstdout: %s\nstderr: %s", tc.wantCode, code, out, errOut)
			}
			if !strings.Contains(errOut, tc.wantErr) {
				t.Errorf("expected stderr to contain %q, got %s", tc.wantErr, errOut)
			}
			if tc.args[0] != "get" {
				if !strings.Contains(out, tc.wantTable) {
					t.Errorf("expected the table to contain %q, got %q", tc.wantTable, out)
				}
				return
			}
			if strings.Contains(errOut, "No workloads found") {
				t.Errorf("a machine format must not report an empty result: %s", errOut)
			}
			want := ""
			if len(tc.want) > 0 {
				want = strings.Join(tc.want, "\n") + "\n"
			}
			if out != want {
				t.Fatalf("expected stdout %q, got %q", want, out)
			}

			// The same listing as JSON holds the original objects, in token order.
			listed, errOut, code := runCmd(t, "get", append(tc.args[1:], "-o", "json")...)
			if code != 0 {
				t.Fatalf("get -o json: exit %d\n%s", code, errOut)
			}
			var originals struct{ Items []workload.View }
			if err := json.Unmarshal([]byte(listed), &originals); err != nil {
				t.Fatalf("decode %q: %v", listed, err)
			}
			if originals.Items == nil {
				// A named get emits its single item bare, without the envelope.
				originals.Items = []workload.View{decodeView(t, listed)}
			}
			if len(originals.Items) != len(tc.want) {
				t.Fatalf("expected %d items, got %d", len(tc.want), len(originals.Items))
			}

			for i, token := range tc.want {
				original := originals.Items[i]
				for _, sub := range []string{"get", "describe"} {
					back, errOut, code := runCmd(t, sub, token, "-o", "json")
					if code != 0 {
						t.Errorf("%s %s: expected exit 0, got %d\n%s", sub, token, code, errOut)
						continue
					}
					got := decodeView(t, back)
					if got.Kind != original.Kind || got.APIVersion != original.APIVersion || got.Name != original.Name {
						t.Errorf("%s %s: expected %s %s/%s, got %s %s/%s", sub, token,
							original.APIVersion, original.Kind, original.Name, got.APIVersion, got.Kind, got.Name)
					}
				}
			}
		})
	}
}

// decodeView reads the identity of a single workload emitted bare by get or
// describe.
func decodeView(t *testing.T, data string) workload.View {
	t.Helper()
	var view workload.View
	if err := json.Unmarshal([]byte(data), &view); err != nil {
		t.Fatalf("decode %q: %v", data, err)
	}
	return view
}
