// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package definitions

import (
	"fmt"
	"slices"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	v1alpha1 "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
)

var GVR = schema.GroupVersionResource{Group: "run.ai", Version: "v1alpha1", Resource: "kartas"}

type Warning struct {
	Reason  string
	Message string
}

const (
	ReasonCollision   = "collision"
	ReasonNoCRD       = "no_crd"
	ReasonForbidden   = "forbidden"
	ReasonUnreachable = "unreachable"
	ReasonInvalid     = "invalid"
)

// Load merges the cluster's Karta objects over the built-in catalog. The caller
// lists GVR cluster-wide; no objects loads the catalog alone. The SDK takes the
// listed objects, not a client, so it stays free of client-go.
func Load(objects []unstructured.Unstructured, enableExperimental bool) (*Resolver, []Warning) {
	cluster, warnings := convert(objects, enableExperimental)
	resolver := New(builtins(enableExperimental), cluster)
	for _, c := range resolver.Collisions() {
		names := make([]string, 0, len(c.Names))
		for _, name := range c.Names {
			names = append(names, fmt.Sprintf("%q", name))
		}
		warnings = append(warnings, Warning{
			Reason: ReasonCollision,
			Message: fmt.Sprintf("%d cluster Karta definitions claim %s: %s",
				len(c.Names), FormatGVK(c.GVK), strings.Join(names, ", ")),
		})
	}
	return resolver, warnings
}

// LoadCatalog returns catalog definitions without reading kubeconfig or contacting Kubernetes.
func LoadCatalog(enableExperimental bool) *Resolver {
	return New(builtins(enableExperimental), nil)
}

func builtins(enableExperimental bool) []*v1alpha1.Karta {
	kartas := catalog.List()
	if !enableExperimental {
		kartas = slices.DeleteFunc(kartas, func(karta *v1alpha1.Karta) bool {
			return karta.Spec.Experimental
		})
	}
	return kartas
}

// ReadWarning explains a failed read of the cluster's definitions, including
// a failure to build a client for it, as the reason only the catalog is shown.
func ReadWarning(err error) Warning {
	switch {
	case apierrors.IsNotFound(err):
		return Warning{
			Reason:  ReasonNoCRD,
			Message: "the kartas.run.ai CRD is not installed; showing built-in definitions only",
		}
	case apierrors.IsForbidden(err):
		return Warning{
			Reason: ReasonForbidden,
			Message: "not allowed to list kartas.run.ai; showing built-in definitions only. " +
				"Ask a cluster administrator for \"list\" permission on kartas.run.ai to include cluster definitions.",
		}
	default:
		return Warning{
			Reason: ReasonUnreachable,
			Message: strings.Join(strings.Fields(
				fmt.Sprintf("could not read Karta definitions from the cluster: %v; showing built-in definitions only", err)), " "),
		}
	}
}

// convert reads the listed Karta objects into typed definitions.
func convert(objects []unstructured.Unstructured, enableExperimental bool) ([]*v1alpha1.Karta, []Warning) {
	var warnings []Warning
	kartas := make([]*v1alpha1.Karta, 0, len(objects))
	for i := range objects {
		// Excluded definitions must not produce conversion warnings either.
		experimental, _, _ := unstructured.NestedBool(objects[i].Object, "spec", "experimental")
		if experimental && !enableExperimental {
			continue
		}
		var karta v1alpha1.Karta
		if err := runtime.DefaultUnstructuredConverter.FromUnstructured(objects[i].Object, &karta); err != nil {
			// One definition this build cannot read must not cost the user the
			// ones it can. Reached through CRD schema skew, not bad input.
			warnings = append(warnings, Warning{
				Reason:  ReasonInvalid,
				Message: fmt.Sprintf("skipping Karta definition %q: %v", objects[i].GetName(), err),
			})
			continue
		}
		kartas = append(kartas, &karta)
	}
	return kartas, warnings
}
