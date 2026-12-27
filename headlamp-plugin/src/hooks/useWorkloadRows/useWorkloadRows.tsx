// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { parseGvkKey } from '../../k8s/gvkKey';
import { useClusters } from '../useClusters/useClusters';
import { useEngineLoad } from '../useEngineLoad/useEngineLoad';
import { useSelectedNamespaces } from '../useSelectedNamespaces/useSelectedNamespaces';
import { ClusterFetcher, ClusterState } from './ClusterFetcher/ClusterFetcher';
import { WorkloadRow } from './workloadRow.types';

// A kind that could not be listed, as a reader of the table needs it: apart
// from the cluster, and with the name and group a person recognises.
export interface KindFailure {
  key: string;
  cluster: string;
  kind: string;
  // group/version, or just the version for the core group.
  apiVersion: string;
  message: string;
  // The operator's reason when the definition is not Ready, empty when it gave
  // none. Absent when no operator reported a problem, which says nothing either
  // way.
  notReadyReason?: string;
}

export interface UseWorkloadRowsResult {
  rows: WorkloadRow[] | null;
  loading: boolean;
  // Set only when nothing could be fetched on any cluster, so a consumer can
  // hide the view.
  error: Error | null;
  // The engine failed to load, so no workload can be described. The other
  // fields are not to be shown meanwhile: a consumer replaces itself with the
  // failure, which unmounts the fetchers.
  engineError: Error | null;
  // Loads the engine and the catalog again. Nothing announces that a failed
  // download could now succeed, so retrying is the user's to ask for.
  retryEngine: () => void;
  // Partial failures. The other kinds loaded, so these belong beside the
  // results rather than in place of them. Minus the kinds under a cluster that
  // produced nothing: errorsByCluster already explains those.
  kindFailures: KindFailure[];
  // Clusters that produced nothing while others did, keyed by cluster. A
  // consumer may take these as covering every kind beneath them.
  errorsByCluster: Record<string, Error>;
  // Clusters that produced rows despite something failing. Their kinds can
  // still fail independently, so these explain nothing about the kinds.
  warningsByCluster: Record<string, Error>;
  // Renders nothing; mounting these is what subscribes to each kind's list.
  fetchers: ReactNode;
}

const KEY_SEPARATOR = '\u0000';

// Cluster names are kubeconfig context names, so one can be "constructor" or
// "toString". A plain lookup would return the inherited member as its state.
function stateOf(states: Record<string, ClusterState>, cluster: string) {
  return Object.prototype.hasOwnProperty.call(states, cluster) ? states[cluster] : undefined;
}

// Merges the definitions (cluster CRs plus embedded catalog) with a live
// per-kind instance list and projects each instance into a row, across every
// selected cluster.
export function useWorkloadRows(): UseWorkloadRowsResult {
  const { error: engineError, loading: engineLoading, attempt, retry } = useEngineLoad();
  const clusters = useClusters();
  const namespaces = useSelectedNamespaces();
  // Entries are scoped by namespace selection as well as cluster. Wiping them
  // on change instead would race the fetchers, whose effects run first.
  const namespaceKey = (namespaces ?? []).join(',');

  const [rowsByKey, setRowsByKey] = useState<Record<string, WorkloadRow[]>>({});
  const [errorsByKey, setErrorsByKey] = useState<Record<string, Error>>({});
  const [clusterStates, setClusterStates] = useState<Record<string, ClusterState>>({});

  // The fetchers are gone while the failure shows, but what they reported
  // stays here, engine message included. Kept past the retry, it would show as
  // a cluster failure before the fresh fetchers answer.
  const retryEngine = useCallback(() => {
    setRowsByKey({});
    setErrorsByKey({});
    setClusterStates({});
    retry();
  }, [retry]);

  // Definition names repeat across clusters and selections, so every entry is
  // scoped by both. Joined by a character no cluster name or kind key holds:
  // both can contain a slash, so a slash would let one cluster's entries pass
  // for another's.
  const scopedKey = useCallback(
    (cluster: string, key: string) => [cluster, namespaceKey, key].join(KEY_SEPARATOR),
    [namespaceKey]
  );

  const onRows = useCallback(
    (cluster: string, key: string, rows: WorkloadRow[]) => {
      setRowsByKey(prev => ({ ...prev, [scopedKey(cluster, key)]: rows }));
    },
    [scopedKey]
  );

  const onError = useCallback(
    (cluster: string, key: string, error: Error | null) => {
      const scoped = scopedKey(cluster, key);
      // Rows do not clear an error: receiving some rows does not mean every
      // namespace succeeded. Only the fetcher knows the list recovered.
      setErrorsByKey(prev => {
        if (error) {
          return { ...prev, [scoped]: error };
        }
        if (!(scoped in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[scoped];
        return next;
      });
    },
    [scopedKey]
  );

  const onState = useCallback(
    (cluster: string, state: ClusterState) => {
      setClusterStates(prev => ({ ...prev, [cluster]: state }));
      // Removed definitions must lose their rows and errors. Otherwise,
      // enabling them again could show stale results before their list returns.
      const expected = new Set(state.expectedKinds.map(name => scopedKey(cluster, name)));
      const keep = <T,>(entries: Record<string, T>) => {
        const kept = Object.fromEntries(
          Object.entries(entries).filter(
            ([key]) => !key.startsWith(`${cluster}${KEY_SEPARATOR}`) || expected.has(key)
          )
        );
        return Object.keys(kept).length === Object.keys(entries).length ? entries : kept;
      };
      setRowsByKey(keep);
      setErrorsByKey(keep);
    },
    [scopedKey]
  );

  // Entries die with the cluster and selection that produced them. Scoping the
  // keys stops one selection reading another's, but returning to an earlier
  // selection would read its own stale entries: they satisfy the loading gate
  // before any list resolves, so a workload deleted meanwhile renders as
  // loaded, and a failing list leaves it there.
  useEffect(() => {
    const keep = <T,>(entries: Record<string, T>) => {
      const kept = Object.fromEntries(
        Object.entries(entries).filter(([key]) => {
          const [entryCluster, entrySelection] = key.split(KEY_SEPARATOR);
          return clusters.includes(entryCluster) && entrySelection === namespaceKey;
        })
      );
      return Object.keys(kept).length === Object.keys(entries).length ? entries : kept;
    };
    setRowsByKey(keep);
    setErrorsByKey(keep);
    setClusterStates(prev =>
      Object.keys(prev).every(cluster => clusters.includes(cluster))
        ? prev
        : Object.fromEntries(Object.entries(prev).filter(([cluster]) => clusters.includes(cluster)))
    );
  }, [clusters, namespaceKey]);

  const fetchers = useMemo(
    () =>
      clusters.map(cluster => (
        <ClusterFetcher
          key={cluster}
          cluster={cluster}
          namespaces={namespaces}
          attempt={attempt}
          onRows={onRows}
          onError={onError}
          onState={onState}
        />
      )),
    [clusters, namespaces, attempt, onRows, onError, onState]
  );

  // Every selected cluster has to have reported its definitions, and every
  // kind it expects has to have reported rows or an error.
  const stillFetching = clusters.some(cluster => {
    const state = stateOf(clusterStates, cluster);
    if (!state || state.loading) {
      return true;
    }
    return state.expectedKinds.some(
      name => !(scopedKey(cluster, name) in rowsByKey) && !(scopedKey(cluster, name) in errorsByKey)
    );
  });

  // Kept apart: a cluster that still produced rows explains nothing about a
  // kind that failed under it, so folding the two would hide real kind errors.
  const errorsByCluster = useMemo(() => {
    const scoped: Record<string, Error> = Object.create(null);
    for (const cluster of clusters) {
      const clusterError = stateOf(clusterStates, cluster)?.error;
      if (clusterError) {
        scoped[cluster] = clusterError;
      }
    }
    return scoped;
  }, [clusters, clusterStates]);

  const warningsByCluster = useMemo(() => {
    const scoped: Record<string, Error> = Object.create(null);
    for (const cluster of clusters) {
      const warning = stateOf(clusterStates, cluster)?.warning;
      if (warning) {
        scoped[cluster] = warning;
      }
    }
    return scoped;
  }, [clusters, clusterStates]);

  const kindErrors = useMemo(() => {
    const found: { cluster: string; name: string; error: Error }[] = [];
    for (const cluster of clusters) {
      const state = stateOf(clusterStates, cluster);
      if (!state) {
        continue;
      }
      for (const name of state.expectedKinds) {
        const error = errorsByKey[scopedKey(cluster, name)];
        if (error) {
          found.push({ cluster, name, error });
        }
      }
      for (const [name, error] of Object.entries(state.discoveryFailures)) {
        found.push({ cluster, name, error });
      }
    }
    return found;
  }, [clusters, clusterStates, errorsByKey, scopedKey]);

  const kindFailures = useMemo(
    () =>
      kindErrors
        .filter(({ cluster }) => !stateOf(clusterStates, cluster)?.error)
        .map(({ cluster, name, error }) => {
          const kind = parseGvkKey(name);
          return {
            key: [cluster, name].join(KEY_SEPARATOR),
            cluster,
            kind: kind?.kind ?? name,
            apiVersion: kind ? (kind.group ? `${kind.group}/${kind.version}` : kind.version) : '',
            message: error.message,
            notReadyReason: stateOf(clusterStates, cluster)?.notReadyByKind?.[name],
          };
        }),
    [kindErrors, clusterStates]
  );

  const loading = engineLoading || stillFetching;
  // Fatal only when nothing is left: one cluster failing among several is
  // partial, and reported through errorsByCluster instead.
  const everyClusterFailed =
    clusters.length > 0 && clusters.every(cluster => !!stateOf(clusterStates, cluster)?.error);
  const error = everyClusterFailed
    ? clusters.map(cluster => stateOf(clusterStates, cluster)?.error).find(Boolean) ?? null
    : null;

  const rows = loading
    ? null
    : clusters.flatMap(cluster =>
        (stateOf(clusterStates, cluster)?.expectedKinds ?? []).flatMap(
          name => rowsByKey[scopedKey(cluster, name)] ?? []
        )
      );

  return {
    rows,
    loading,
    error,
    engineError,
    retryEngine,
    kindFailures,
    errorsByCluster,
    warningsByCluster,
    fetchers,
  };
}
