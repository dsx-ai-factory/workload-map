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
	"github.com/dsx-ai-factory/workload-map/internal/kube"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/definitions"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/view"
)

// collectAllTypes lists the top-level workloads of every covered type. A type
// or an owner the caller cannot read degrades the result with a warning.
func collectAllTypes(
	ctx context.Context, access genericclioptions.RESTClientGetter, look lookup, opts *getOptions,
) ([]view.View, []string, error) {
	// Live discovery, not the cached client: a cached read may predate a group
	// failing, and the listing tells a failed group from an absent one.
	cached, err := access.ToDiscoveryClient()
	if err != nil {
		return nil, nil, fmt.Errorf("kubernetes discovery: %w", err)
	}
	cluster := kube.Cluster{
		Dynamic:   look.dyn,
		Discovery: discovery.NewDiscoveryClient(cached.RESTClient()),
		Mapper:    look.mapper,
	}
	return kube.ListAllTypes(ctx, cluster, look.resolver, workload.NewOwnerWalker(look.metadata, look.mapper),
		listOptions(look.namespace, opts))
}

// typeColumn names a row by Kind, as Kind.group where covered groups share it.
func typeColumn(resolver *definitions.Resolver) func(view.View) string {
	groups := map[string]map[string]bool{}
	for _, def := range resolver.List() {
		gvk := catalog.RootKey(def.Karta)
		if groups[gvk.Kind] == nil {
			groups[gvk.Kind] = map[string]bool{}
		}
		groups[gvk.Kind][gvk.Group] = true
	}
	return func(dv view.View) string {
		group := schema.FromAPIVersionAndKind(dv.APIVersion, dv.Kind).Group
		if len(groups[dv.Kind]) < 2 || group == "" {
			return dv.Kind
		}
		return dv.Kind + "." + group
	}
}
