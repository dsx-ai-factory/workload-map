// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useEffect, useRef } from 'react';
import type { ListedDefinition } from '../../lib/karta/definitions';
import { useKartaDefinitions } from '../useKartaDefinitions/useKartaDefinitions';
import { useServedKinds, type UseServedKindsResult } from '../useServedKinds/useServedKinds';

export type ClusterDiscovery = UseServedKindsResult;

export interface ClusterDefinitions {
  definitions: ListedDefinition[];
  crdMissing: boolean;
  loading: boolean;
  // Whether the cluster's own list has answered. Until then every catalog
  // definition looks active, so the status is not yet known.
  statusPending: boolean;
  error: Error | null;
  discovery: ClusterDiscovery;
}

export interface DefinitionsFetcherProps {
  cluster: string;
  attempt?: number;
  onState: (cluster: string, state: ClusterDefinitions) => void;
}

// One per selected cluster. Definitions and discovery are answered per cluster
// and each needs its own hook call, which the Rules of Hooks forbid in a loop,
// so the per-cluster work lives in a component. Renders nothing itself.
export function DefinitionsFetcher({ cluster, attempt, onState }: DefinitionsFetcherProps) {
  const { listed, crdMissing, loading, statusPending, error } = useKartaDefinitions(
    cluster,
    attempt
  );
  // Every listed definition, not only the ones selected: an overridden one
  // names the same kind as the one that replaces it, so the same group/versions
  // are asked about.
  const discovery = useServedKinds(
    cluster,
    listed.map(definition => definition.karta.spec?.structureDefinition?.rootComponent?.kind),
    attempt
  );

  // useKartaDefinitions rebuilds its objects every render, so what identifies
  // them is the stable key, and the objects are read through a ref or reporting
  // state would loop. A cluster definition changes its resourceVersion with any
  // edit, status included, and a catalog one never changes.
  const definitionsKey = listed
    .map(
      definition =>
        `${definition.origin}/${definition.karta.metadata.name}/${definition.status}/` +
        `${definition.inactiveReason ?? ''}/${definition.karta.metadata.resourceVersion ?? ''}`
    )
    .join('|');
  const latest = useRef({ listed });
  latest.current = { listed };

  useEffect(() => {
    onState(cluster, {
      definitions: latest.current.listed,
      crdMissing,
      loading,
      statusPending,
      error,
      discovery,
    });
  }, [cluster, definitionsKey, crdMissing, loading, statusPending, error, discovery, onState]);

  return null;
}
