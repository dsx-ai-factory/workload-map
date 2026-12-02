// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package workloads renders the workload roots of the scale test. The real
// controllers create every child, and KWOK runs every Pod.
package workloads

import (
	"bytes"
	"embed"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"text/template"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"sigs.k8s.io/yaml"
)

// Kind is one workload type: the name prefix of its roots, its resource and its template.
type Kind struct {
	Prefix   string
	Resource schema.GroupVersionResource
	template *template.Template
}

// Labels and annotations the scale test sets.
const (
	// NamespacePrefix starts every load namespace name: karta-load-<n>.
	NamespacePrefix = "karta-load-"
	// TargetLabel marks a load namespace; the exporter selects namespaces by it.
	TargetLabel = "loadtest.karta/target"
	// RootLabel marks a root. JobSet and LWS copy it to their children, so a root
	// is also the object without an owner.
	RootLabel = "loadtest.karta/root"
	// NodeLabel marks the KWOK nodes the scale test owns. The load selects them by
	// it, so it never lands on fake nodes of the cluster's own.
	NodeLabel = "loadtest.karta/node"
	// FailAnnotation moves a Running Pod to Failed through the KWOK stage.
	FailAnnotation = "loadtest.karta/fail"
)

var (
	//go:embed templates/*.yaml
	templateFS embed.FS

	// Deployment and the other kinds below, in the order the runner creates them.
	Deployment      = mustKind("web", "deployment.yaml", schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"})
	Job             = mustKind("batch", "job.yaml", schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "jobs"})
	JobSet          = mustKind("train", "jobset.yaml", schema.GroupVersionResource{Group: "jobset.x-k8s.io", Version: "v1alpha2", Resource: "jobsets"})
	LeaderWorkerSet = mustKind("serve", "lws.yaml", schema.GroupVersionResource{Group: "leaderworkerset.x-k8s.io", Version: "v1", Resource: "leaderworkersets"})
	Pod             = mustKind("solo", "pod.yaml", schema.GroupVersionResource{Version: "v1", Resource: "pods"})

	// Kinds lists every workload type.
	Kinds = []Kind{Deployment, Job, JobSet, LeaderWorkerSet, Pod}

	churnSuffix = regexp.MustCompile(`-c[0-9]+$`)
)

func mustKind(prefix, file string, gvr schema.GroupVersionResource) Kind {
	return Kind{
		Prefix:   prefix,
		Resource: gvr,
		template: template.Must(template.New(file).Option("missingkey=error").ParseFS(templateFS, "templates/"+file)),
	}
}

// Name is the name of the i-th root of a kind in a namespace, starting at 1.
func (k Kind) Name(i int) string {
	return k.Prefix + "-" + strconv.Itoa(i)
}

// Render returns the root object called name, with pods Pods each running image.
func (k Kind) Render(namespace, name string, pods int, image string) (*unstructured.Unstructured, error) {
	var buf bytes.Buffer
	data := struct {
		Name  string
		Pods  int
		Image string
	}{name, pods, image}
	if err := k.template.Execute(&buf, data); err != nil {
		return nil, fmt.Errorf("render %s %s: %w", k.Prefix, name, err)
	}
	// Through JSON, so numbers decode as int64 the way unstructured objects hold them.
	raw, err := yaml.YAMLToJSON(buf.Bytes())
	if err != nil {
		return nil, fmt.Errorf("decode %s %s: %w", k.Prefix, name, err)
	}
	obj := &unstructured.Unstructured{}
	if err := obj.UnmarshalJSON(raw); err != nil {
		return nil, fmt.Errorf("decode %s %s: %w", k.Prefix, name, err)
	}
	obj.SetNamespace(namespace)
	return obj, nil
}

// ChurnName is the name of the copy that replaces a root in a churn cycle. A new
// name per cycle means a copy never waits for the old children to be collected,
// and old and new selectors never overlap.
func ChurnName(name string, cycle int) string {
	return churnSuffix.ReplaceAllString(name, "") + "-c" + strconv.Itoa(cycle)
}

// NamespaceName is the name of the i-th load namespace, starting at 0.
func NamespaceName(i int) string {
	return NamespacePrefix + strconv.Itoa(i)
}

// IsLoadNamespace reports whether a namespace was created by the scale test.
func IsLoadNamespace(name string) bool {
	rest, ok := strings.CutPrefix(name, NamespacePrefix)
	if !ok || rest == "" {
		return false
	}
	_, err := strconv.Atoi(rest)
	return err == nil
}
