// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package workload

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/definitions"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/view"
)

var (
	// ErrNotInstalled reports a covered type the cluster does not serve, so no
	// workload of it can exist.
	ErrNotInstalled = errors.New("not installed in this cluster")
	// ErrWorkloadNotFound reports a named workload the cluster does not hold.
	ErrWorkloadNotFound = errors.New("not found")
	// ErrNameAcrossTypes reports a name given to ListAllTypes, which lists
	// every type and so has no single type to read the name from.
	ErrNameAcrossTypes = errors.New("listing every type takes no name")
	// ErrNameWithSelector reports a name and a selector given together. A
	// named read is a Get, which takes no selector.
	ErrNameWithSelector = errors.New("a name cannot be combined with a selector")
	// ErrNameWithoutNamespace reports a name for a namespaced type with no
	// namespace. The API serves a named read only within one namespace.
	ErrNameWithoutNamespace = errors.New("a name needs a namespace")
)

// ListOptions narrows a listing.
type ListOptions struct {
	// Namespace to list in. Empty lists every namespace, and a cluster-scoped
	// type is always listed cluster-wide.
	Namespace string
	// Name reads the one workload so named instead of listing.
	Name string
	// Selector is a label selector on the workload root, in kubectl syntax.
	Selector string
	// ChunkSize is the list page size. Zero lists without paging.
	ChunkSize int64
	// Phases keeps the workloads matching any of these normalized phases. It
	// applies after resolution, so it does not reduce API cost. Empty keeps all.
	Phases []string
}

// Cluster is the access ListAllTypes needs.
type Cluster struct {
	Dynamic dynamic.Interface
	// Discovery tells an API group that failed discovery from one that is
	// absent, and should read live. Nil skips the failed-group warnings.
	Discovery discovery.DiscoveryInterface
	Mapper    meta.RESTMapper
}

// OwnerChecker reports whether no object in obj's controller owner chain is of
// a covered kind. An error means the chain could not be walked to its end.
// Without one, ListAllTypes also returns the workloads another covered one owns.
type OwnerChecker interface {
	TopLevel(ctx context.Context, obj *unstructured.Unstructured, covered func(schema.GroupKind) bool) (bool, error)
}

// List resolves the workloads of the type def covers and returns the namespace
// searched. An object that fails to resolve is a warning, not an error.
func List(
	ctx context.Context, dyn dynamic.Interface, mapper meta.RESTMapper, def definitions.Definition, opts ListOptions,
) (views []view.View, searched string, warnings []string, err error) {
	gvk := catalog.RootKey(def.Karta)
	namespace := opts.Namespace
	if opts.Name != "" && opts.Selector != "" {
		return nil, namespace, nil, ErrNameWithSelector
	}

	mapping, err := mapper.RESTMapping(gvk.GroupKind(), gvk.Version)
	switch {
	case meta.IsNoMatchError(err):
		return nil, namespace, nil, fmt.Errorf("%s is %w", gvk.Kind, ErrNotInstalled)
	case err != nil:
		// Discovery failed, so reporting this type as not installed would be
		// misleading.
		return nil, namespace, nil, fmt.Errorf("discover %s: %w", gvk.Kind, err)
	}

	// A cluster-scoped root is searched cluster-wide, so the namespace must drop
	// out of the diagnostics too.
	switch {
	case mapping.Scope.Name() == meta.RESTScopeNameRoot:
		namespace = ""
	case opts.Name != "" && namespace == "":
		return nil, namespace, nil, fmt.Errorf("%s %q: %w", gvk.Kind, opts.Name, ErrNameWithoutNamespace)
	}

	objects, err := list(ctx, dyn, mapping, namespace, opts)
	switch {
	case err == nil:
	case apierrors.IsNotFound(err) && opts.Name != "":
		where := ""
		if namespace != "" {
			where = " in namespace " + namespace
		}
		return nil, namespace, nil, fmt.Errorf("%s %q %w%s", gvk.Kind, opts.Name, ErrWorkloadNotFound, where)
	case opts.Name != "":
		return nil, namespace, nil, fmt.Errorf("get %s %q: %w", gvk.Kind, opts.Name, err)
	case apierrors.IsForbidden(err):
		// Being denied is not an empty result: the caller cannot be told either
		// way, so it must not read as "no workloads found".
		return nil, namespace, nil, fmt.Errorf("not allowed to list %s: %w", gvk.Kind, err)
	default:
		return nil, namespace, nil, fmt.Errorf("list %s: %w", gvk.Kind, err)
	}

	for i := range objects {
		object := &objects[i]
		resolved, err := view.Resolve(ctx, object, def)
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("could not resolve %s/%s: %v", gvk.Kind, object.GetName(), err))
			continue
		}
		if !matchesPhase(resolved, opts.Phases) {
			continue
		}
		views = append(views, *resolved)
	}
	return views, namespace, warnings, nil
}

// ListAllTypes lists the top-level workloads of every covered type. What the
// caller cannot read degrades the result with a warning, not an error.
func ListAllTypes(
	ctx context.Context, cluster Cluster, resolver *definitions.Resolver, owners OwnerChecker, opts ListOptions,
) ([]view.View, []string, error) {
	if opts.Name != "" {
		return nil, nil, ErrNameAcrossTypes
	}
	var failed map[string]error
	if cluster.Discovery != nil {
		var err error
		if failed, err = failedGroups(ctx, cluster.Discovery); err != nil {
			return nil, nil, err
		}
	}
	versions, kinds := resolver.CoveredVersions()

	// Listing every kind first settles the covered set, so a kind left out
	// never hides what it owns.
	mappings, warnings, err := discoverKinds(cluster.Mapper, resolver, failed, versions, kinds)
	if err != nil {
		return nil, warnings, err
	}
	listed, listWarnings, err := listKinds(ctx, cluster, resolver, opts, versions, kinds, mappings)
	warnings = append(warnings, listWarnings...)
	if err != nil {
		return nil, warnings, err
	}
	views, viewWarnings := topLevelViews(ctx, owners, opts, versions, listed)
	return views, append(warnings, viewWarnings...), nil
}

// failedGroups returns the API groups discovery cannot read, whose kinds the
// mapper would report as absent. A group names every version that failed.
func failedGroups(ctx context.Context, client discovery.DiscoveryInterface) (map[string]error, error) {
	_, _, err := discovery.ToDiscoveryInterfaceWithContext(client).ServerGroupsAndResourcesWithContext(ctx)
	var failed *discovery.ErrGroupDiscoveryFailed
	switch {
	case err == nil:
		return nil, nil
	case errors.As(err, &failed):
		versions := make(map[string][]schema.GroupVersion, len(failed.Groups))
		for gv := range failed.Groups {
			versions[gv.Group] = append(versions[gv.Group], gv)
		}
		groups := make(map[string]error, len(versions))
		for group, gvs := range versions {
			slices.SortFunc(gvs, func(a, b schema.GroupVersion) int { return strings.Compare(a.Version, b.Version) })
			causes := make([]string, 0, len(gvs))
			for _, gv := range gvs {
				causes = append(causes, fmt.Sprintf("%s: %v", gv, failed.Groups[gv]))
			}
			groups[group] = errors.New(strings.Join(causes, "; "))
		}
		return groups, nil
	default:
		return nil, fmt.Errorf("kubernetes discovery: %w", err)
	}
}

// discoverKinds maps each covered Kind to its served version. A Kind it cannot
// map, or finds only at an uncovered version, leaves versions, the latter with a warning.
func discoverKinds(
	mapper meta.RESTMapper, resolver *definitions.Resolver, failed map[string]error,
	versions map[schema.GroupKind][]string, kinds []schema.GroupKind,
) (map[schema.GroupKind]*meta.RESTMapping, []string, error) {
	var warnings []string
	mappings := map[schema.GroupKind]*meta.RESTMapping{}
	for _, gk := range kinds {
		mapping, err := mapper.RESTMapping(gk, versions[gk]...)
		switch {
		case err == nil:
			mappings[gk] = mapping
			continue
		case !meta.IsNoMatchError(err):
			return nil, warnings, fmt.Errorf("discover %s: %w", gk.Kind, err)
		}
		served, err := mapper.RESTMapping(gk)
		switch {
		case meta.IsNoMatchError(err):
			// Absent types are the norm, so skipping one is silent, unless its
			// group failed discovery and it may well exist.
			if groupErr, ok := failed[gk.Group]; ok {
				warnings = append(warnings, fmt.Sprintf("not listing %s: API discovery failed for %v", gk.Kind, groupErr))
			}
			delete(versions, gk)
			continue
		case err != nil:
			return nil, warnings, fmt.Errorf("discover %s: %w", gk.Kind, err)
		}

		// A Karta maps one version's fields, which another version may lack, so
		// the warning names the covering Kartas to fix.
		var covers []string
		for _, def := range resolver.List() {
			if gvk := catalog.RootKey(def.Karta); gvk.GroupKind() == gk {
				covers = append(covers, fmt.Sprintf("Karta %q covers %s", def.Karta.Name, definitions.FormatGVK(gvk)))
			}
		}
		warnings = append(warnings, fmt.Sprintf("not listing %s: %s, but the cluster serves %s",
			gk.Kind, strings.Join(covers, " and "), definitions.FormatGVK(served.GroupVersionKind)))
		delete(versions, gk)
	}
	return mappings, warnings, nil
}

// listedKind is one covered Kind's objects, with the definition that reads them.
type listedKind struct {
	gk      schema.GroupKind
	def     definitions.Definition
	objects []unstructured.Unstructured
}

// listKinds lists every mapped Kind. A Kind left out also leaves versions, so
// the owner walk treats it as uncovered.
func listKinds(
	ctx context.Context, cluster Cluster, resolver *definitions.Resolver, opts ListOptions,
	versions map[schema.GroupKind][]string, kinds []schema.GroupKind, mappings map[schema.GroupKind]*meta.RESTMapping,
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
		kind, warning, err := listKind(ctx, cluster.Dynamic, resolver, opts, mapping)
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

// listKind lists one covered Kind. A nil result leaves it out, with a warning
// unless the server just stopped serving it.
func listKind(
	ctx context.Context, dyn dynamic.Interface, resolver *definitions.Resolver, opts ListOptions, mapping *meta.RESTMapping,
) (*listedKind, string, error) {
	gk := mapping.GroupVersionKind.GroupKind()
	def, err := resolver.Resolve(mapping.GroupVersionKind)
	if err != nil {
		return nil, fmt.Sprintf("not listing %s: %v", gk.Kind, err), nil
	}

	namespace := opts.Namespace
	if mapping.Scope.Name() == meta.RESTScopeNameRoot {
		namespace = ""
	}
	objects, err := list(ctx, dyn, mapping, namespace, opts)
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
// the phase filter. An object whose owner chain cannot be walked is kept, with
// a warning.
func topLevelViews(
	ctx context.Context, owners OwnerChecker, opts ListOptions, versions map[schema.GroupKind][]string,
	listed []*listedKind,
) ([]view.View, []string) {
	covered := func(gk schema.GroupKind) bool {
		_, ok := versions[gk]
		return ok
	}

	var (
		views    []view.View
		warnings []string
		failures WalkFailures
	)
	for _, kind := range listed {
		for i := range kind.objects {
			object := &kind.objects[i]
			// Walking first drops nested objects before the costlier resolve.
			top, walkErr := true, error(nil)
			if owners != nil {
				top, walkErr = owners.TopLevel(ctx, object, covered)
			}
			// A failed walk keeps the object, so only a finished walk can drop it.
			if walkErr == nil && !top {
				continue
			}
			resolved, err := view.Resolve(ctx, object, kind.def)
			if err != nil {
				warnings = append(warnings, fmt.Sprintf("could not resolve %s/%s: %v", kind.gk.Kind, object.GetName(), err))
				continue
			}
			if !matchesPhase(resolved, opts.Phases) {
				continue
			}
			// Hiding the object would drop a real workload over a permission
			// error, with nothing to tell the caller.
			if walkErr != nil {
				failures.Add(walkErr, kind.gk.Kind+"/"+object.GetName())
			}
			views = append(views, *resolved)
		}
	}

	// Grouping by cause keeps one unreadable owner kind to one warning.
	return views, append(warnings, failures.Warnings(func(cause string, objects []string) string {
		if len(objects) == 1 {
			return fmt.Sprintf("listing %s, though it may belong to another workload: %s", objects[0], cause)
		}
		return fmt.Sprintf("listing %s and %d more, though they may belong to another workload: %s",
			objects[0], len(objects)-1, cause)
	})...)
}

// list reads one type, following continuation tokens. A named request is a Get,
// so a missing name is NotFound rather than an empty list.
func list(
	ctx context.Context, dyn dynamic.Interface, mapping *meta.RESTMapping, namespace string, opts ListOptions,
) ([]unstructured.Unstructured, error) {
	client := dyn.Resource(mapping.Resource).Namespace(namespace)

	if opts.Name != "" {
		object, err := client.Get(ctx, opts.Name, metav1.GetOptions{})
		if err != nil {
			return nil, err
		}
		return []unstructured.Unstructured{*object}, nil
	}

	var objects []unstructured.Unstructured
	options := metav1.ListOptions{Limit: opts.ChunkSize, LabelSelector: opts.Selector}
	for {
		page, err := client.List(ctx, options)
		if err != nil {
			return nil, err
		}
		objects = append(objects, page.Items...)

		options.Continue = page.GetContinue()
		if options.Continue == "" {
			return objects, nil
		}
	}
}

func matchesPhase(resolved *view.View, requested []string) bool {
	if len(requested) == 0 {
		return true
	}
	// Both sides come from the ResourceStatus enum, so the match is exact.
	for _, want := range requested {
		if slices.Contains(resolved.Phases, want) {
			return true
		}
	}
	return false
}

// WalkFailures groups the objects whose owner chain could not be walked by the
// error that stopped each walk, in the order the causes were first met.
type WalkFailures struct {
	causes  []string
	objects map[string][]string
}

// Add records object under the cause err names.
func (f *WalkFailures) Add(err error, object string) {
	cause := err.Error()
	if f.objects == nil {
		f.objects = map[string][]string{}
	}
	if _, seen := f.objects[cause]; !seen {
		f.causes = append(f.causes, cause)
	}
	f.objects[cause] = append(f.objects[cause], object)
}

// Warnings renders one warning per cause.
func (f *WalkFailures) Warnings(warning func(cause string, objects []string) string) []string {
	warnings := make([]string, 0, len(f.causes))
	for _, cause := range f.causes {
		warnings = append(warnings, warning(cause, f.objects[cause]))
	}
	return warnings
}
