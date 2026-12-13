// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import type { ReportCRDError } from '../../components/definitionName/KartaCRDFetcher';
import { buildDefinitionRow, type DefinitionRow } from '../../components/definitions/definitionRow';
import type { ReportInstancesError } from '../../components/definitions/InstancesErrorContext';
import { isForbidden } from '../../lib/karta/isForbidden';
import { useClusters } from '../useClusters/useClusters';
import { useEngineLoad } from '../useEngineLoad/useEngineLoad';
import {
  type ClusterDefinitions,
  type ClusterDiscovery,
  DefinitionsFetcher,
} from './DefinitionsFetcher';

// What failed: the definitions, the Instances discovery, or the Karta CRD behind the name links.
export type FailureScope = 'definitions' | 'instances' | 'links';

export interface UseDefinitionRowsResult {
  // null until every selected cluster has answered once. After that, rows of
  // clusters that are reloading are left out and the rest stay.
  rows: DefinitionRow[] | null;
  loading: boolean;
  // Clusters with something that could not be read, one entry each. Rows may
  // still show for them, since the embedded catalog survives a failed cluster
  // list.
  failures: { cluster: string; scope: FailureScope; error: Error }[];
  // A Map, like the state behind it: a cluster named after an inherited object
  // property, such as constructor, must read as absent until it reports.
  discoveryByCluster: ReadonlyMap<string, ClusterDiscovery>;
  // Whether any selected cluster has the Karta CRD, which the Origin and Ready
  // columns depend on.
  hasKartaCRD: boolean;
  retry: () => void;
  // The engine failed to load, and the catalog behind every row with it. The
  // other fields are not to be shown meanwhile: a consumer replaces itself with
  // the failure, which unmounts the fetchers.
  engineError: Error | null;
  // Loads the engine again and forgets what the unmounted fetchers reported.
  retryEngine: () => void;
  // The retry attempt of the CRD read of each cluster that failed.
  crdAttempts: ReadonlyMap<string, number>;
  reportCRDError: ReportCRDError;
  // For the table to say that access checks of a cluster failed, or recovered.
  reportAccessError: ReportCRDError;
  // For the Instances cells to say that a list of theirs failed.
  reportInstancesError: ReportInstancesError;
  // Must be rendered: the per-cluster work lives in them.
  fetchers: ReactNode;
}

// The errors with the one of a cluster set, or cleared with null. The same map
// is returned when nothing changes.
function withError(
  previous: ReadonlyMap<string, Error>,
  cluster: string,
  error: Error | null
): ReadonlyMap<string, Error> {
  if ((previous.get(cluster) ?? null) === error) {
    return previous;
  }
  const next = new Map(previous);
  if (error) {
    next.set(cluster, error);
  } else {
    next.delete(cluster);
  }
  return next;
}

// A cluster's state once it has reported and finished loading, else undefined.
function settledState(states: ReadonlyMap<string, ClusterDefinitions>, cluster: string) {
  const state = states.get(cluster);
  return state && !state.loading ? state : undefined;
}

// Definitions of every selected cluster, one row per definition per cluster.
// Definitions merge by root kind within a cluster, never across them: two
// clusters each defining Deployment would otherwise collapse into one.
export function useDefinitionRows(): UseDefinitionRowsResult {
  const { error: engineError, retry: loadEngineAgain } = useEngineLoad();
  // One counter per cluster, so a retry restarts only the ones that failed.
  const [attempts, setAttempts] = useState<ReadonlyMap<string, number>>(new Map());
  // Its own counter, so a CRD-only retry does not reload fine definitions.
  const [crdAttempts, setCrdAttempts] = useState<ReadonlyMap<string, number>>(new Map());
  const [crdErrors, setCrdErrors] = useState<ReadonlyMap<string, Error>>(new Map());
  const [accessErrors, setAccessErrors] = useState<ReadonlyMap<string, Error>>(new Map());
  const clusters = useClusters();
  const [states, setStates] = useState<ReadonlyMap<string, ClusterDefinitions>>(new Map());
  // Lists the Instances cells could not read, by cluster and then by kind and
  // reporter.
  const [listErrors, setListErrors] = useState<
    Map<string, Map<string, { name: string; error: Error }>>
  >(new Map());
  const reportInstancesError = useCallback<ReportInstancesError>(
    (cluster, kind, error, reporter) => {
      // Per reporter as well as per kind: two rows can show the same kind, and an
      // error stays until the last of them clears it.
      const key = `${kind.group}/${kind.version}/${kind.kind}\n${reporter}`;
      setListErrors(previous => {
        const forCluster = previous.get(cluster);
        if (!error ? !forCluster?.has(key) : forCluster?.get(key)?.error === error) {
          return previous;
        }
        const next = new Map(previous);
        const updated = new Map(forCluster);
        if (error) {
          updated.set(key, { name: kind.kind, error });
        } else {
          updated.delete(key);
        }
        if (updated.size > 0) {
          next.set(cluster, updated);
        } else {
          next.delete(cluster);
        }
        return next;
      });
    },
    []
  );
  const reportCRDError = useCallback<ReportCRDError>(
    (cluster, error) => setCrdErrors(previous => withError(previous, cluster, error)),
    []
  );
  const reportAccessError = useCallback<ReportCRDError>(
    (cluster, error) => setAccessErrors(previous => withError(previous, cluster, error)),
    []
  );
  const onState = useCallback(
    (cluster: string, state: ClusterDefinitions) =>
      setStates(previous => new Map(previous).set(cluster, state)),
    []
  );

  // A cluster that is deselected leaves its state behind, and selecting it
  // again would show those old rows until its new fetcher reports.
  useEffect(() => {
    setStates(previous => {
      const kept = [...previous].filter(([cluster]) => clusters.includes(cluster));
      return kept.length === previous.size ? previous : new Map(kept);
    });
  }, [clusters]);

  const fetchers = useMemo(
    () =>
      clusters.map(cluster => (
        <DefinitionsFetcher
          key={`${cluster}:${attempts.get(cluster) ?? 0}`}
          cluster={cluster}
          attempt={attempts.get(cluster) ?? 0}
          onState={onState}
        />
      )),
    [clusters, attempts, onState]
  );

  const loading = clusters.some(cluster => !settledState(states, cluster));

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
            const state = settledState(states, cluster);
            return !state
              ? []
              : state.definitions.map(definition =>
                  buildDefinitionRow(definition, cluster, state.statusPending)
                );
          }),
    [loading, loadedOnce, clusters, states]
  );

  const failures = useMemo(() => {
    const failed = clusters.flatMap((cluster): UseDefinitionRowsResult['failures'] => {
      const state = settledState(states, cluster);
      if (!state) {
        return [];
      }
      // The definitions and the discovery behind the counts fail on their own:
      // a refused list must not hide a discovery that also failed, or there is
      // nothing to retry.
      const found: UseDefinitionRowsResult['failures'] = state.error
        ? [{ cluster, scope: 'definitions', error: state.error }]
        : [];
      // A group that failed is only final once discovery stops asking.
      if (state.discovery.loading) {
        return found;
      }
      if (state.discovery.error) {
        return [...found, { cluster, scope: 'instances', error: state.discovery.error }];
      }
      const failedGroupVersions = [...state.discovery.failedGroupVersions];
      if (failedGroupVersions.length === 0) {
        return found;
      }
      const error = new Error(`${failedGroupVersions.join(', ')} did not answer`);
      // Forbidden only when every group refused: one 502 among them is still
      // a fault worth retrying.
      return [
        ...found,
        {
          cluster,
          scope: 'instances',
          error: failedGroupVersions.every(groupVersion =>
            isForbidden(state.discovery.groupVersionErrors.get(groupVersion))
          )
            ? Object.assign(error, { status: 403 })
            : error,
        },
      ];
    });

    // A list that failed behind a count is a failure of the instances, like a
    // failed discovery: one entry per cluster, since the page keys alerts by
    // cluster and scope.
    for (const cluster of clusters) {
      const lists = [...(listErrors.get(cluster)?.values() ?? [])];
      if (lists.length === 0) {
        continue;
      }
      const names = [...new Set(lists.map(list => list.name))];
      const message = `${names.join(', ')} could not be listed: ${lists[0].error.message}`;
      const existing = failed.findIndex(
        failure => failure.cluster === cluster && failure.scope === 'instances'
      );
      if (existing === -1) {
        failed.push({ cluster, scope: 'instances', error: new Error(message) });
      } else {
        // Without the status: a fault among the failures is not a refusal.
        failed[existing] = {
          cluster,
          scope: 'instances',
          error: new Error(`${failed[existing].error.message}; ${message}`),
        };
      }
    }
    for (const cluster of clusters) {
      const error = crdErrors.get(cluster) ?? accessErrors.get(cluster);
      if (error) {
        failed.push({ cluster, scope: 'links', error });
      }
    }
    return failed;
  }, [clusters, states, listErrors, crdErrors, accessErrors]);

  // Remounting a fetcher restarts the hooks inside it, and dropping its state
  // puts that cluster back in its first-load state. Clusters that answered are
  // left alone, so one failing cluster does not blank the others. The cluster
  // list is not reset by the attempt counter, but remounting the fetcher mounts
  // its list query again, and that requests the list again even when it loaded
  // earlier and then failed to refresh: a retry restores its rows without
  // waiting for the cache to go stale.
  //
  // A CRD-only failure restarts just that read and keeps the rows.
  const retry = useCallback(() => {
    const scopes = new Map<string, Set<FailureScope>>();
    failures.forEach(failure =>
      scopes.set(failure.cluster, (scopes.get(failure.cluster) ?? new Set()).add(failure.scope))
    );
    const reload =
      scopes.size > 0
        ? new Set(
            [...scopes]
              .filter(([, kinds]) => [...kinds].some(kind => kind !== 'links'))
              .map(([cluster]) => cluster)
          )
        : new Set(clusters);
    const relink = new Set(
      [...scopes].filter(([, kinds]) => kinds.has('links')).map(([cluster]) => cluster)
    );
    const bump = (targets: Set<string>) => (previous: ReadonlyMap<string, number>) => {
      const next = new Map(previous);
      for (const cluster of targets) {
        next.set(cluster, (previous.get(cluster) ?? 0) + 1);
      }
      return next;
    };
    if (reload.size > 0) {
      setStates(previous => new Map([...previous].filter(([cluster]) => !reload.has(cluster))));
      setAttempts(bump(reload));
    }
    if (relink.size > 0) {
      setCrdAttempts(bump(relink));
    }
  }, [failures, clusters]);

  // The fetchers are gone while the failure shows, but what they reported stays
  // here, engine message included. Kept past the retry, it would show as a
  // cluster failure before the fresh fetchers answer.
  const retryEngine = useCallback(() => {
    setStates(new Map());
    setCrdErrors(new Map());
    setAccessErrors(new Map());
    setListErrors(new Map());
    // Back to the first-load state, or the table would show an empty list while
    // the clusters answer again.
    setLoadedOnce(false);
    loadEngineAgain();
  }, [loadEngineAgain]);

  const discoveryByCluster = useMemo(
    () =>
      new Map(
        clusters.flatMap((cluster): [string, ClusterDiscovery][] => {
          const state = states.get(cluster);
          return state ? [[cluster, state.discovery]] : [];
        })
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
    hasKartaCRD:
      clusters.length === 0 || !clusters.every(cluster => states.get(cluster)?.crdMissing),
    retry,
    engineError,
    retryEngine,
    crdAttempts,
    reportCRDError,
    reportAccessError,
    reportInstancesError,
    fetchers,
  };
}
