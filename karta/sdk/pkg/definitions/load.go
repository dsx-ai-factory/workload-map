// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package definitions

import (
	"context"
	"fmt"
	"slices"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"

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

// loader accumulates the warnings one cluster read produces.
type loader struct {
	warnings           []Warning
	enableExperimental bool
}

func (l *loader) warn(reason, format string, args ...any) {
	l.warnings = append(l.warnings, Warning{Reason: reason, Message: fmt.Sprintf(format, args...)})
}

// Load merges the cluster's definitions over the built-in catalog. A failed read
// degrades to the catalog with a warning. An untyped nil client loads the catalog
// alone; a typed nil pointer in the interface is not nil and panics.
func Load(ctx context.Context, dyn dynamic.Interface, enableExperimental bool) (*Resolver, []Warning) {
	l := &loader{enableExperimental: enableExperimental}
	var cluster []*v1alpha1.Karta
	if dyn != nil {
		var err error
		if cluster, err = l.listWithClient(ctx, dyn); err != nil {
			l.warnings = append(l.warnings, ReadWarning(err))
			cluster = nil
		}
	}

	resolver := New(builtins(enableExperimental), cluster)
	for _, c := range resolver.Collisions() {
		names := make([]string, 0, len(c.Names))
		for _, name := range c.Names {
			names = append(names, fmt.Sprintf("%q", name))
		}
		l.warn(ReasonCollision, "%d cluster Karta definitions claim %s: %s",
			len(c.Names), FormatGVK(c.GVK), strings.Join(names, ", "))
	}
	return resolver, l.warnings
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

// listWithClient reads every Karta in the cluster through a dynamic client.
// Kartas are cluster-scoped, so the request carries no namespace and no selector.
func (l *loader) listWithClient(ctx context.Context, dyn dynamic.Interface) ([]*v1alpha1.Karta, error) {
	list, err := dyn.Resource(GVR).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("list Karta definitions: %w", err)
	}

	kartas := make([]*v1alpha1.Karta, 0, len(list.Items))
	for i := range list.Items {
		// Excluded definitions must not produce conversion warnings either.
		experimental, _, _ := unstructured.NestedBool(list.Items[i].Object, "spec", "experimental")
		if experimental && !l.enableExperimental {
			continue
		}
		var karta v1alpha1.Karta
		if err := runtime.DefaultUnstructuredConverter.FromUnstructured(list.Items[i].Object, &karta); err != nil {
			// One definition this build cannot read must not cost the user the
			// ones it can. Reached through CRD schema skew, not bad input.
			l.warn(ReasonInvalid, "skipping Karta definition %q: %v", list.Items[i].GetName(), err)
			continue
		}
		kartas = append(kartas, &karta)
	}
	return kartas, nil
}
