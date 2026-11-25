// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { ApiProxy } from '@kinvolk/headlamp-plugin/lib';
import { useEffect, useMemo, useRef, useState } from 'react';
import { GroupVersionKind } from '../../lib/karta/karta.types';

export interface ServedKind {
  // Only discovery knows this: MPIJob is "mpijobs", Milvus is "milvuses".
  plural: string;
  namespaced: boolean;
}

export interface UseServedKindsResult {
  // null while loading and when discovery failed: not known, not empty.
  served: Map<string, ServedKind> | null;
  // Group/versions that did not answer, so a kind missing from `served` can be
  // told from one the cluster does not have.
  failedGroupVersions: Set<string>;
  // Group/versions that answered, so a kind can settle before the slowest one.
  answeredGroupVersions: Set<string>;
  loading: boolean;
  error: Error | null;
}

// Group is empty for core kinds, matching discovery's groupVersion strings. The
// failed and requested group/versions are matched against those strings, so
// every caller builds them here rather than each writing the rule again.
export function groupVersionOf(group: string, version: string): string {
  return group ? `${group}/${version}` : version;
}

// Discovery lists resources under a group/version string already, so the key
// is built from that string without taking it apart.
function kindKeyIn(groupVersion: string, kind: string): string {
  return `${groupVersion}/${kind}`;
}

export function servedKindKey(group: string, version: string, kind: string): string {
  return kindKeyIn(groupVersionOf(group, version), kind);
}

// What discovery says about one kind on one cluster: not known yet, failed, not
// served there, or served with the plural and scope the list needs.
export type KindDiscovery =
  | { phase: 'loading' | 'missing' }
  // Forbidden when the cluster refused the discovery request: the user's
  // permissions, not a fault.
  | { phase: 'failed'; forbidden: boolean }
  | { phase: 'served'; served: ServedKind };

export function kindDiscovery(
  discovery: UseServedKindsResult | undefined,
  kind: GroupVersionKind
): KindDiscovery {
  const groupVersion = groupVersionOf(kind.group, kind.version);
  if (discovery?.error || discovery?.failedGroupVersions.has(groupVersion)) {
    const status = (discovery.error as (Error & { status?: number }) | null)?.status;
    return { phase: 'failed', forbidden: status === 403 };
  }
  if (!discovery) {
    return { phase: 'loading' };
  }
  const served = discovery.served?.get(servedKindKey(kind.group, kind.version, kind.kind));
  if (served) {
    return { phase: 'served', served };
  }
  // Its own group/version answering settles it, whatever the others are doing.
  // One nobody has answered yet, such as a group/version a new definition just
  // named, is not missing even while the hook has not started asking about it.
  return discovery.answeredGroupVersions.has(groupVersion)
    ? { phase: 'missing' }
    : { phase: 'loading' };
}

interface ApiGroupList {
  groups?: { versions?: { groupVersion?: string }[] }[];
}

interface ApiResourceList {
  resources?: { name?: string; kind?: string; namespaced?: boolean }[];
}

function discoveryPath(groupVersion: string): string {
  // The core group is served at /api/v1; every other group lives under /apis.
  return groupVersion.includes('/') ? `/apis/${groupVersion}` : `/api/${groupVersion}`;
}

// Longer than a healthy cluster needs and far shorter than the client's
// default, so a request that hangs ends as an error instead of endless dots.
const DISCOVERY_TIMEOUT_MS = 15000;

// Which group/versions the cluster serves at all. Asked before anything else,
// because requesting the resource list of a group it does not serve is itself
// a 404.
async function fetchGroupVersions(cluster: string): Promise<Set<string>> {
  const groupList = (await ApiProxy.request(
    '/apis',
    { cluster, timeout: DISCOVERY_TIMEOUT_MS },
    false,
    true
  )) as ApiGroupList;
  const servedGroupVersions = new Set<string>(['v1']);
  for (const group of groupList.groups ?? []) {
    for (const version of group.versions ?? []) {
      if (version.groupVersion) {
        servedGroupVersions.add(version.groupVersion);
      }
    }
  }
  return servedGroupVersions;
}

interface ResolvedGroupVersion {
  groupVersion: string;
  served: Map<string, ServedKind>;
  failed: boolean;
}

// Reads one group/version's resources, which supply the plural and scope.
async function fetchResources(
  cluster: string,
  groupVersion: string
): Promise<ResolvedGroupVersion> {
  const served = new Map<string, ServedKind>();
  let list: ApiResourceList;
  try {
    list = (await ApiProxy.request(
      discoveryPath(groupVersion),
      { cluster, timeout: DISCOVERY_TIMEOUT_MS },
      false,
      true
    )) as ApiResourceList;
  } catch {
    // One group failing must not discard what the others answered.
    return { groupVersion, served, failed: true };
  }

  for (const resource of list.resources ?? []) {
    // Subresources are reported as "pods/status" and are not listable.
    if (!resource.name || !resource.kind || resource.name.includes('/')) {
      continue;
    }
    served.set(kindKeyIn(groupVersion, resource.kind), {
      plural: resource.name,
      namespaced: resource.namespaced !== false,
    });
  }
  return { groupVersion, served, failed: false };
}

interface DiscoveryCache {
  cluster: string;
  // The /apis promise rather than its result, so concurrent runs share it.
  groupVersions: Promise<Set<string>> | null;
  served: Map<string, ServedKind>;
  failed: Set<string>;
  pending: Map<string, Promise<void>>;
  // Group/versions already resolved, including those the cluster does not
  // serve: those contribute no kinds and asking again would gain nothing.
  asked: Set<string>;
}

function newCache(cluster: string): DiscoveryCache {
  return {
    cluster,
    groupVersions: null,
    served: new Map(),
    failed: new Set(),
    pending: new Map(),
    asked: new Set(),
  };
}

// Reports which of the given kinds the cluster serves, since listing one it
// does not costs a 404 retried with backoff. Per kind rather than per group:
// kubeflow.org/v1 is served, but MPIJob lives in v2beta1.
export function useServedKinds(
  cluster: string,
  kinds: (GroupVersionKind | undefined)[],
  attempt = 0
): UseServedKindsResult {
  const [served, setServed] = useState<Map<string, ServedKind> | null>(null);
  const [failedGroupVersions, setFailedGroupVersions] = useState<Set<string>>(new Set());
  const [answeredGroupVersions, setAnsweredGroupVersions] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  // Definitions arrive in waves, the catalog first and the cluster's own CRs
  // after, so the kind set grows and this effect re-runs, often before the
  // first run has finished. Keeping what the cluster answered, and sharing the
  // in-flight promise per group/version, means a later run asks only about
  // what is new instead of repeating /apis and every group.
  const cache = useRef<DiscoveryCache>(newCache(''));

  // The caller rebuilds its kinds array every render, so the effect keys off
  // the group/versions it needs rather than the array's identity.
  const requested = [
    ...new Set(kinds.filter(kind => !!kind).map(kind => groupVersionOf(kind.group, kind.version))),
  ]
    .sort()
    .join(',');

  // Keyed by cluster too: plurals and scope are answered per cluster.
  useEffect(() => {
    let cancelled = false;

    if (cache.current.cluster !== cluster) {
      // Another cluster's answers describe different paths entirely.
      cache.current = newCache(cluster);
      setServed(null);
      setFailedGroupVersions(new Set());
      setAnsweredGroupVersions(new Set());
    }
    setError(null);

    // Captured once, so a late answer writes into the cache its request was
    // made against. Reading cache.current in the continuation would let a
    // previous cluster's answer land in the cache of whatever is current by
    // the time it resolves.
    const runCache = cache.current;

    const publish = () => {
      if (!cancelled) {
        setServed(new Map(runCache.served));
        setFailedGroupVersions(new Set(runCache.failed));
        setAnsweredGroupVersions(new Set(runCache.asked));
      }
    };

    if (cluster === '' || requested === '') {
      // Nothing to ask: settle rather than wait on a request never made.
      setLoading(false);
      return;
    }

    const wanted = requested.split(',');
    const outstanding = wanted.filter(groupVersion => !runCache.asked.has(groupVersion));
    if (outstanding.length === 0) {
      publish();
      setLoading(false);
      return;
    }
    setLoading(true);

    (async () => {
      // A rejected promise would otherwise be cached as an answer, so a single
      // hiccup would keep every later wave from ever asking again.
      runCache.groupVersions ??= fetchGroupVersions(cluster).catch((err: unknown) => {
        runCache.groupVersions = null;
        throw err;
      });
      const groupVersions = await runCache.groupVersions;

      await Promise.all(
        outstanding.map(groupVersion => {
          // Every run publishes for itself: the run that started the request
          // may be cancelled by now, and its publish would then do nothing.
          const inFlight = runCache.pending.get(groupVersion);
          if (inFlight) {
            return inFlight.then(publish);
          }
          // A group the cluster does not serve is answered too: it contributes
          // no kinds, and asking would be the 404 this exists to avoid.
          if (!groupVersions.has(groupVersion)) {
            runCache.asked.add(groupVersion);
            publish();
            return Promise.resolve();
          }
          const resolving = fetchResources(cluster, groupVersion).then(resolved => {
            runCache.pending.delete(groupVersion);
            if (resolved.failed) {
              // Retried on the next wave, rather than silence passing for an
              // answer.
              runCache.failed.add(groupVersion);
              return;
            }
            runCache.failed.delete(groupVersion);
            runCache.asked.add(groupVersion);
            for (const [key, value] of resolved.served) {
              runCache.served.set(key, value);
            }
          });
          runCache.pending.set(groupVersion, resolving);
          return resolving.then(publish);
        })
      );
    })()
      .then(publish)
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err : new Error(String(err)));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [cluster, requested, attempt]);

  // Changes identity only when one of the five does, so a caller can depend on
  // the object whole instead of naming each field.
  return useMemo(
    () => ({ served, failedGroupVersions, answeredGroupVersions, loading, error }),
    [served, failedGroupVersions, answeredGroupVersions, loading, error]
  );
}
