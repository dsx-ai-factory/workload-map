// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { buildDefinitionRow, type DefinitionRow } from '../../components/definitions/definitionRow';
import { isForbidden } from '../../lib/karta/isForbidden';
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
  // null until every selected cluster has answered once. After that, rows of
  // clusters that are reloading are left out and the rest stay.
  rows: DefinitionRow[] | null;
  loading: boolean;
  // Clusters with something that could not be read, one entry each. Rows may
  // still show for them, since the embedded catalog survives a failed cluster
  // list.
  failures: { cluster: string; scope: FailureScope; error: Error }[];
  discoveryByCluster: Record<string, ClusterDiscovery>;
  // Whether any selected cluster has the Karta CRD, which the Origin and Ready
  // columns depend on.
  hasKartaCRD: boolean;
  retry: () => void;
  // Must be rendered: the per-cluster work lives in them.
  fetchers: ReactNode;
}

// Definitions of every selected cluster, one row per definition per cluster.
// Definitions merge by root kind within a cluster, never across them: two
// clusters each defining Deployment would otherwise collapse into one.
export function useDefinitionRows(): UseDefinitionRowsResult {
  // One counter per cluster, so a retry restarts only the ones that failed.
  const [attempts, setAttempts] = useState<Record<string, number>>({});
  const clusters = useClusters();
  const [states, setStates] = useState<Record<string, ClusterDefinitions>>({});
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
          key={`${cluster}:${attempts[cluster] ?? 0}`}
          cluster={cluster}
          attempt={attempts[cluster] ?? 0}
          onState={onState}
        />
      )),
    [clusters, attempts, onState]
  );

  const loading = clusters.some(cluster => !states[cluster] || states[cluster].loading);

  // Set once every cluster has answered, so a later retry or newly selected
  // cluster does not take the table back to its first-load state.
  const [loadedOnce, setLoadedOnce] = useState(false);
  useEffect(() => {
    if (!loading) {
      setLoadedOnce(true);
    }
  }, [loading]);

  const rows = useMemo(
    () =>
      loading && !loadedOnce
        ? null
        : clusters.flatMap(cluster => {
            const state = states[cluster];
            return !state || state.loading
              ? []
              : state.definitions.map(definition =>
                  buildDefinitionRow(definition, cluster, state.statusPending)
                );
          }),
    [loading, loadedOnce, clusters, states]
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
        if (failedGroupVersions.length === 0) {
          return [];
        }
        const error = new Error(`${failedGroupVersions.join(', ')} did not answer`);
        // Forbidden only when every group refused: one 502 among them is still
        // a fault worth retrying.
        return [
          {
            cluster,
            scope: 'instances' as const,
            error: failedGroupVersions.every(groupVersion =>
              isForbidden(state.discovery.groupVersionErrors.get(groupVersion))
            )
              ? Object.assign(error, { status: 403 })
              : error,
          },
        ];
      }),
    [clusters, states]
  );

  // Remounting a fetcher restarts the hooks inside it, and dropping its state
  // puts that cluster back in its first-load state. Clusters that answered are
  // left alone, so one failing cluster does not blank the others. The cluster
  // list is not reset by the attempt counter: one that never loaded is
  // requested again, but one that loaded and then failed to refresh keeps its
  // cached data until it goes stale, so a retry does not send a new request
  // for it.
  const retry = useCallback(() => {
    const failed = new Set(failures.map(failure => failure.cluster));
    const targets = failed.size > 0 ? failed : new Set(clusters);
    setStates(previous =>
      Object.fromEntries(Object.entries(previous).filter(([cluster]) => !targets.has(cluster)))
    );
    setAttempts(previous => {
      const next = { ...previous };
      for (const cluster of targets) {
        next[cluster] = (previous[cluster] ?? 0) + 1;
      }
      return next;
    });
  }, [failures, clusters]);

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
    hasKartaCRD: clusters.length === 0 || !clusters.every(cluster => states[cluster]?.crdMissing),
    retry,
    fetchers,
  };
}
