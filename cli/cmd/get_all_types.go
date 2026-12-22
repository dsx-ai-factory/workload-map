// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/version"
	"k8s.io/cli-runtime/pkg/genericclioptions"
	"k8s.io/client-go/discovery"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/definitions"
	"github.com/dsx-ai-factory/workload-map/cli/pkg/workload"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
)

// collectAllTypes lists the top-level workloads of every covered type. A type
// or an owner the caller cannot read degrades the result with a warning.
func collectAllTypes(ctx context.Context, look lookup, opts *getOptions) ([]workload.View, []string, error) {
	versions, kinds := coveredVersions(look.resolver)

	// Listing every kind first settles the covered set, so a kind left out
	// never hides what it owns.
	mappings, warnings, err := discoverKinds(ctx, look, versions, kinds)
	if err != nil {
		return nil, warnings, err
	}
	listed, listWarnings, err := listKinds(ctx, look, opts, versions, kinds, mappings)
	warnings = append(warnings, listWarnings...)
	if err != nil {
		return nil, warnings, err
	}
	views, viewWarnings, err := topLevelViews(ctx, look, opts, versions, listed)
	return views, append(warnings, viewWarnings...), err
}

// failedGroups returns the API groups live discovery cannot read, whose kinds
// the mapper would report as absent. A cached read may predate the failure.
func failedGroups(ctx context.Context, access genericclioptions.RESTClientGetter) (map[string]error, error) {
	client, err := access.ToDiscoveryClient()
	if err != nil {
		return nil, fmt.Errorf("kubernetes discovery: %w", err)
	}
	_, _, err = discovery.NewDiscoveryClient(client.RESTClient()).ServerGroupsAndResourcesWithContext(ctx)
	var failed *discovery.ErrGroupDiscoveryFailed
	switch {
	case err == nil:
		return nil, nil
	case errors.As(err, &failed):
		groups := make(map[string]error, len(failed.Groups))
		for gv, gvErr := range failed.Groups {
			groups[gv.Group] = fmt.Errorf("%s: %w", gv, gvErr)
		}
		return groups, nil
	default:
		return nil, fmt.Errorf("kubernetes discovery: %w", err)
	}
}

// discoverKinds maps each covered Kind to its served version. A Kind it cannot
// map, or finds only at an uncovered version, leaves versions, the latter with a warning.
func discoverKinds(
	ctx context.Context,
	look lookup, versions map[schema.GroupKind][]string, kinds []schema.GroupKind,
) (map[schema.GroupKind]*meta.RESTMapping, []string, error) {
	var warnings []string
	mapper := meta.ToRESTMapperWithContext(look.mapper)
	mappings := map[schema.GroupKind]*meta.RESTMapping{}
	for _, gk := range kinds {
		mapping, err := mapper.RESTMappingWithContext(ctx, gk, versions[gk]...)
		switch {
		case err == nil:
			mappings[gk] = mapping
			continue
		case !meta.IsNoMatchError(err):
			return nil, warnings, fmt.Errorf("discover %s: %w", gk.Kind, err)
		}
		served, err := mapper.RESTMappingWithContext(ctx, gk)
		switch {
		case meta.IsNoMatchError(err):
			// Absent types are the norm, so skipping one is silent, unless its
			// group failed discovery and it may well exist.
			if groupErr, failed := look.failedGroups[gk.Group]; failed {
				warnings = append(warnings, fmt.Sprintf("not listing %s: API discovery failed for %v", gk.Kind, groupErr))
			}
			delete(versions, gk)
			continue
		case err != nil:
			return nil, warnings, fmt.Errorf("discover %s: %w", gk.Kind, err)
		}
		// A Karta maps one version's fields, which another version may lack.
		warnings = append(warnings, fmt.Sprintf("not listing %s: %s, but the cluster serves %s",
			gk.Kind, coveringKartas(look.resolver, gk), definitions.FormatGVK(served.GroupVersionKind)))
		delete(versions, gk)
	}
	return mappings, warnings, nil
}

// coveringKartas names the Kartas covering gk and the versions they map, as in
// `Karta "stack" covers example.com/v99/WorkloadStack`.
func coveringKartas(resolver *definitions.Resolver, gk schema.GroupKind) string {
	var covers []string
	for _, def := range resolver.List() {
		gvk := catalog.RootKey(def.Karta)
		if gvk.GroupKind() == gk {
			covers = append(covers, fmt.Sprintf("Karta %q covers %s", def.Karta.Name, definitions.FormatGVK(gvk)))
		}
	}
	return strings.Join(covers, " and ")
}

// coveredVersions returns each covered Kind's versions, most stable first, so a
// Kind covered at several versions is listed once.
func coveredVersions(resolver *definitions.Resolver) (map[schema.GroupKind][]string, []schema.GroupKind) {
	versions := map[schema.GroupKind][]string{}
	var kinds []schema.GroupKind
	for _, def := range resolver.List() {
		gvk := catalog.RootKey(def.Karta)
		if gvk.Version == "" || gvk.Kind == "" {
			continue
		}
		gk := gvk.GroupKind()
		if _, seen := versions[gk]; !seen {
			kinds = append(kinds, gk)
		}
		if !slices.Contains(versions[gk], gvk.Version) {
			versions[gk] = append(versions[gk], gvk.Version)
		}
	}
	for _, gk := range kinds {
		slices.SortFunc(versions[gk], func(a, b string) int {
			return version.CompareKubeAwareVersionStrings(b, a)
		})
	}
	return versions, kinds
}

// listKinds lists every mapped Kind. A Kind left out also leaves versions, so
// the owner walk treats it as uncovered.
func listKinds(
	ctx context.Context, look lookup, opts *getOptions, versions map[schema.GroupKind][]string,
	kinds []schema.GroupKind, mappings map[schema.GroupKind]*meta.RESTMapping,
) ([]*listedKind, []string, error) {
	var (
		listed   []*listedKind
		warnings []string
	)
	for _, gk := range kinds {
		mapping, ok := mappings[gk]
		if !ok {
			continue
		}
		kind, warning, err := listKind(ctx, look, opts, mapping)
		switch {
		case err != nil:
			return nil, warnings, err
		case kind == nil:
			if warning != "" {
				warnings = append(warnings, warning)
			}
			delete(versions, gk)
		default:
			listed = append(listed, kind)
		}
	}
	return listed, warnings, nil
}

// listedKind is one covered Kind's objects, with the definition that reads them.
type listedKind struct {
	gk      schema.GroupKind
	def     definitions.Definition
	objects []unstructured.Unstructured
}

// listKind lists one covered Kind. A nil result leaves it out, with a warning
// unless the server just stopped serving it.
func listKind(
	ctx context.Context, look lookup, opts *getOptions, mapping *meta.RESTMapping,
) (*listedKind, string, error) {
	gk := mapping.GroupVersionKind.GroupKind()
	def, err := look.resolver.Resolve(mapping.GroupVersionKind)
	if err != nil {
		return nil, fmt.Sprintf("not listing %s: %v", gk.Kind, err), nil
	}

	namespace := look.namespace
	if mapping.Scope.Name() == meta.RESTScopeNameRoot {
		namespace = ""
	}
	objects, err := list(ctx, look.dyn, mapping, namespace, opts)
	switch {
	case err == nil:
		return &listedKind{gk: gk, def: def, objects: objects}, "", nil
	case apierrors.IsForbidden(err):
		return nil, fmt.Sprintf("not allowed to list %s, so the result leaves it out", gk.Kind), nil
	case apierrors.IsNotFound(err):
		// A cached discovery can outlive an uninstalled CRD.
		return nil, "", nil
	default:
		return nil, "", fmt.Errorf("list %s: %w", gk.Kind, err)
	}
}

// topLevelViews resolves the listed objects no covered Kind owns and that pass
// --phase. An object whose owner chain cannot be walked is kept, with a warning.
func topLevelViews(
	ctx context.Context, look lookup, opts *getOptions, versions map[schema.GroupKind][]string,
	listed []*listedKind,
) ([]workload.View, []string, error) {
	walker := workload.NewOwnerWalker(look.metadata, look.mapper)
	covered := func(gk schema.GroupKind) bool {
		_, ok := versions[gk]
		return ok
	}

	var (
		results  workloadResolutions
		failures workload.WalkFailures
	)
	for _, kind := range listed {
		for i := range kind.objects {
			object := &kind.objects[i]
			// Walking first drops nested objects before the costlier resolve.
			top, walkErr := walker.TopLevel(ctx, object, covered)
			if err := ctx.Err(); err != nil {
				return nil, nil, err
			}
			if !top {
				continue
			}
			if !results.resolve(ctx, object, kind.def, opts.phases) {
				continue
			}
			// Hiding the object would drop a real workload over a permission
			// error, with nothing to tell the caller.
			if walkErr != nil {
				failures.Add(walkErr, kind.gk.Kind+"/"+object.GetName())
			}
		}
	}

	// Grouping by cause keeps one unreadable owner kind to one warning.
	views, warnings, err := results.result()
	return views, append(warnings, failures.Warnings(func(cause string, objects []string) string {
		if len(objects) == 1 {
			return fmt.Sprintf("listing %s, though it may belong to another workload: %s", objects[0], cause)
		}
		return fmt.Sprintf("listing %s and %d more, though they may belong to another workload: %s",
			objects[0], len(objects)-1, cause)
	})...), err
}

// typeColumn names a row by Kind, as Kind.group where covered groups share it.
func typeColumn(resolver *definitions.Resolver) func(workload.View) string {
	groups := map[string]map[string]bool{}
	for _, def := range resolver.List() {
		gvk := catalog.RootKey(def.Karta)
		if groups[gvk.Kind] == nil {
			groups[gvk.Kind] = map[string]bool{}
		}
		groups[gvk.Kind][gvk.Group] = true
	}
	return func(view workload.View) string {
		group := schema.FromAPIVersionAndKind(view.APIVersion, view.Kind).Group
		if len(groups[view.Kind]) < 2 || group == "" {
			return view.Kind
		}
		return view.Kind + "." + group
	}
}
