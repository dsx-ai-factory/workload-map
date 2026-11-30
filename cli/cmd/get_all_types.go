// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"context"
	"fmt"

	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/cli-runtime/pkg/genericclioptions"
	"k8s.io/client-go/discovery"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/workload"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/definitions"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/karta"
)

// collectAllTypes lists the top-level workloads of every covered type. A type
// or an owner the caller cannot read degrades the result with a warning.
func collectAllTypes(
	ctx context.Context, access genericclioptions.RESTClientGetter, look lookup, opts *getOptions,
) ([]karta.View, []string, error) {
	// Live discovery, not the cached client: a cached read may predate a group
	// failing, and the listing tells a failed group from an absent one.
	cached, err := access.ToDiscoveryClient()
	if err != nil {
		return nil, nil, fmt.Errorf("kubernetes discovery: %w", err)
	}
	cluster := karta.Cluster{
		Dynamic:   look.dyn,
		Discovery: discovery.NewDiscoveryClient(cached.RESTClient()),
		Mapper:    look.mapper,
	}
	return karta.ListAllTypes(ctx, cluster, look.resolver, workload.NewOwnerWalker(look.metadata, look.mapper),
		listOptions(look.namespace, opts))
}

// typeColumn names a row by Kind, as Kind.group where covered groups share it.
func typeColumn(resolver *definitions.Resolver) func(karta.View) string {
	groups := map[string]map[string]bool{}
	for _, def := range resolver.List() {
		gvk := catalog.RootKey(def.Karta)
		if groups[gvk.Kind] == nil {
			groups[gvk.Kind] = map[string]bool{}
		}
		groups[gvk.Kind][gvk.Group] = true
	}
	return func(view karta.View) string {
		group := schema.FromAPIVersionAndKind(view.APIVersion, view.Kind).Group
		if len(groups[view.Kind]) < 2 || group == "" {
			return view.Kind
		}
		return view.Kind + "." + group
	}
}
