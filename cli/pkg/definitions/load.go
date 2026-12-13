// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package definitions reads the cluster's Karta definitions for the CLI. The
// SDK merges them over the catalog; this package holds the cluster API call.
package definitions

import (
	"context"
	"errors"
	"fmt"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/cli-runtime/pkg/genericclioptions"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"

	sdk "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/definitions"
)

// Load builds the resolver every CLI command looks definitions up in: the
// built-in catalog plus the cluster's definitions. No kubeconfig at all is the
// offline case, so it is the one failure not warned about.
func Load(ctx context.Context, rcg genericclioptions.RESTClientGetter, enableExperimental bool) (*sdk.Resolver, []sdk.Warning) {
	cfg, err := rcg.ToRESTConfig()
	if err != nil {
		err = fmt.Errorf("kubernetes config: %w", err)
	} else {
		// Per-config: the global handler would leak to every other client, and
		// its output would land in the middle of machine-readable stderr.
		cfg.WarningHandler = rest.NoWarnings{}
		var dyn dynamic.Interface
		if dyn, err = dynamic.NewForConfig(cfg); err == nil {
			return readCluster(ctx, dyn, enableExperimental)
		}
		err = fmt.Errorf("kubernetes dynamic client: %w", err)
	}

	resolver, warnings := sdk.Load(nil, enableExperimental)
	// The error arrives wrapped, which defeats clientcmd.IsEmptyConfig on its own.
	for cause := err; cause != nil; cause = errors.Unwrap(cause) {
		if clientcmd.IsEmptyConfig(cause) {
			return resolver, warnings
		}
	}
	return resolver, append([]sdk.Warning{sdk.ReadWarning(err)}, warnings...)
}

// readCluster lists the cluster's Kartas and merges them over the catalog.
// A failed list degrades to the catalog with a warning. Kartas are
// cluster-scoped, so the request carries no namespace and no selector.
func readCluster(ctx context.Context, dyn dynamic.Interface, enableExperimental bool) (*sdk.Resolver, []sdk.Warning) {
	list, err := dyn.Resource(sdk.GVR).List(ctx, metav1.ListOptions{})
	if err != nil {
		resolver, warnings := sdk.Load(nil, enableExperimental)
		return resolver, append([]sdk.Warning{
			sdk.ReadWarning(fmt.Errorf("list Karta definitions: %w", err)),
		}, warnings...)
	}
	return sdk.Load(list.Items, enableExperimental)
}
