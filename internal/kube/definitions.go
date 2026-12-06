// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package kube reads Karta definitions and workloads from a cluster through
// client-go, for the components in this repository. It is not part of the SDK
// and makes no compatibility promise.
package kube

import (
	"context"
	"fmt"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/dynamic"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/definitions"
)

// LoadDefinitions lists the cluster's Kartas and merges them over the catalog.
// A failed list degrades to the catalog with a warning. Kartas are
// cluster-scoped, so the request carries no namespace and no selector.
func LoadDefinitions(
	ctx context.Context, dyn dynamic.Interface, enableExperimental bool,
) (*definitions.Resolver, []definitions.Warning) {
	list, err := dyn.Resource(definitions.GVR).List(ctx, metav1.ListOptions{})
	if err != nil {
		resolver, warnings := definitions.Load(nil, enableExperimental)
		return resolver, append([]definitions.Warning{
			definitions.ReadWarning(fmt.Errorf("list Karta definitions: %w", err)),
		}, warnings...)
	}
	return definitions.Load(list.Items, enableExperimental)
}
