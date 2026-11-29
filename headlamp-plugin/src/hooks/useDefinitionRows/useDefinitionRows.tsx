// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { buildDefinitionRow, type DefinitionRow } from '../../components/definitions/definitionRow';
import { useClusters } from '../useClusters/useClusters';
import {
  type ClusterDefinitions,
  type ClusterDiscovery,
  DefinitionsFetcher,
} from './DefinitionsFetcher';

// What failed: the definitions themselves, or only the discovery behind the
// Instances column, which leaves the definitions readable.
export type FailureScope = 'definitions' | 'instances';

export interface UseDefinitionRowsResult {
  // null until every selected cluster has answered.
  rows: DefinitionRow[] | null;
  loading: boolean;
  // Clusters with something that could not be read, one entry each. Rows may
  // still show for them, since the embedded catalog survives a failed cluster
  // list.
  failures: { cluster: string; scope: FailureScope; error: Error }[];
  discoveryByCluster: Record<string, ClusterDiscovery>;
  // Every definition is a catalog one where the CRD is missing, so the Origin
  // column would repeat the same value on each row, and the Ready column would
  // say N/A on every one.
  showOrigin: boolean;
  retry: () => void;
  // Must be rendered: the per-cluster work lives in them.
  fetchers: ReactNode;
}

// Definitions of every selected cluster, one row per definition per cluster.
// Definitions merge by root kind within a cluster, never across them: two
// clusters each defining Deployment would otherwise collapse into one.
export function useDefinitionRows(): UseDefinitionRowsResult {
  const [attempt, setAttempt] = useState(0);
  const clusters = useClusters();
  const [states, setStates] = useState<Record<string, ClusterDefinitions>>({});
  // Remounting every fetcher restarts the hooks inside and dropping the state
  // puts the table back in its first-load state. The cluster list is not reset
  // by the attempt counter: one that never loaded is requested again, but one
  // that loaded and then failed to refresh keeps its cached data until it goes
  // stale, so a retry does not send a new request for it.
  const retry = useCallback(() => {
    setStates({});
    setAttempt(previous => previous + 1);
  }, []);
  const onState = useCallback(
    (cluster: string, state: ClusterDefinitions) =>
      setStates(previous => ({ ...previous, [cluster]: state })),
    []
  );

  // A cluster that is deselected leaves its state behind, and selecting it
  // again would show those old rows until its new fetcher reports.
  useEffect(() => {
    setStates(previous => {
      const kept = Object.keys(previous).filter(cluster => clusters.includes(cluster));
      return kept.length === Object.keys(previous).length
        ? previous
        : Object.fromEntries(kept.map(cluster => [cluster, previous[cluster]]));
    });
  }, [clusters]);

  const fetchers = useMemo(
    () =>
      clusters.map(cluster => (
        <DefinitionsFetcher
          key={`${cluster}:${attempt}`}
          cluster={cluster}
          attempt={attempt}
          onState={onState}
        />
      )),
    [clusters, attempt, onState]
  );

  const loading = clusters.some(cluster => !states[cluster] || states[cluster].loading);

  const rows = useMemo(
    () =>
      loading
        ? null
        : clusters.flatMap(cluster =>
            states[cluster].definitions.map(definition =>
              buildDefinitionRow(definition, cluster, states[cluster].statusPending)
            )
          ),
    [loading, clusters, states]
  );

  const failures = useMemo(
    () =>
      clusters.flatMap((cluster): UseDefinitionRowsResult['failures'] => {
        const state = states[cluster];
        if (!state || state.loading) {
          return [];
        }
        if (state.error) {
          return [{ cluster, scope: 'definitions' as const, error: state.error }];
        }
        // A group that failed is only final once discovery stops asking.
        if (state.discovery.loading) {
          return [];
        }
        if (state.discovery.error) {
          return [{ cluster, scope: 'instances' as const, error: state.discovery.error }];
        }
        const failedGroupVersions = [...state.discovery.failedGroupVersions];
        return failedGroupVersions.length > 0
          ? [
              {
                cluster,
                scope: 'instances' as const,
                error: new Error(`${failedGroupVersions.join(', ')} did not answer`),
              },
            ]
          : [];
      }),
    [clusters, states]
  );

  const discoveryByCluster = useMemo(
    () =>
      Object.fromEntries(
        clusters.flatMap(cluster => (states[cluster] ? [[cluster, states[cluster].discovery]] : []))
      ),
    [clusters, states]
  );

  return {
    rows,
    loading,
    failures,
    discoveryByCluster,
    // Not yet known counts as present, because rows are shown before the
    // cluster list answers: waiting for it would hold the table on an
    // unreachable cluster. The cost is that these columns drop out if the
    // answer is that the CRD is missing.
    showOrigin: clusters.length === 0 || !clusters.every(cluster => states[cluster]?.crdMissing),
    retry,
    fetchers,
  };
}
