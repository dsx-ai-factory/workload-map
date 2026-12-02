// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"context"
	"errors"
	"fmt"

	"k8s.io/cli-runtime/pkg/genericclioptions"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"

	"github.com/dsx-ai-factory/workload-map/internal/kube"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/definitions"
)

func RESTConfig(rcg genericclioptions.RESTClientGetter) (*rest.Config, error) {
	cfg, err := rcg.ToRESTConfig()
	if err != nil {
		return nil, fmt.Errorf("kubernetes config: %w", err)
	}
	return cfg, nil
}

func ResolvedNamespace(rcg genericclioptions.RESTClientGetter) (string, bool, error) {
	return rcg.ToRawKubeConfigLoader().Namespace()
}

// loadClusterDefinitions loads the catalog plus the cluster's definitions. No
// kubeconfig at all is the offline case, so it is the one failure not warned about.
func loadClusterDefinitions(
	ctx context.Context, rcg genericclioptions.RESTClientGetter, enableExperimental bool,
) (*definitions.Resolver, []definitions.Warning) {
	// Built apart from newDynamicClient, which tests replace with a fake that
	// serves no Kartas.
	cfg, err := RESTConfig(rcg)
	if err == nil {
		// Per-config: the global handler would leak to every other client, and
		// its output would land in the middle of machine-readable stderr.
		cfg.WarningHandler = rest.NoWarnings{}
		var dyn dynamic.Interface
		if dyn, err = dynamic.NewForConfig(cfg); err == nil {
			return kube.LoadDefinitions(ctx, dyn, enableExperimental)
		}
		err = fmt.Errorf("kubernetes dynamic client: %w", err)
	}

	resolver, warnings := definitions.Load(nil, enableExperimental)
	// The error arrives wrapped, which defeats clientcmd.IsEmptyConfig on its own.
	for cause := err; cause != nil; cause = errors.Unwrap(cause) {
		if clientcmd.IsEmptyConfig(cause) {
			return resolver, warnings
		}
	}
	return resolver, append([]definitions.Warning{definitions.ReadWarning(err)}, warnings...)
}
