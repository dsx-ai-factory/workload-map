// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { ApiProxy } from '@kinvolk/headlamp-plugin/lib';
import { useEffect, useMemo, useRef, useState } from 'react';
import { isForbidden } from '../../lib/karta/isForbidden';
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
  // Why each of those failed, so a 403 can be told from a 502 or a timeout.
  groupVersionErrors: Map<string, unknown>;
  // Group/versions that answered, served or not, so a kind can settle before
  // the slowest group/version does.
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

export function servedKindKey(group: string, version: string, kind: string): string {
  return `${groupVersionOf(group, version)}/${kind}`;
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
  if (discovery?.error) {
    return { phase: 'failed', forbidden: isForbidden(discovery.error) };
  }
  if (!discovery) {
    return { phase: 'loading' };
  }
  // Before the failed groups: a group whose refresh failed still has what its
  // earlier answer served, and only the kinds that answer lacked are failed.
  const served = discovery.served?.get(servedKindKey(kind.group, kind.version, kind.kind));
  if (served) {
    return { phase: 'served', served };
  }
  if (discovery.failedGroupVersions.has(groupVersion)) {
    return {
      phase: 'failed',
      forbidden: isForbidden(discovery.groupVersionErrors.get(groupVersion)),
    };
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

// Longer than a healthy cluster needs and far shorter than the client's
// default, so a request that hangs ends as an error instead of endless dots.
const DISCOVERY_TIMEOUT_MS = 15000;

// The client's own timeout stops counting once the response headers arrive on
// older Headlamp versions, so a server that sends part of the body and then
// stalls was never cut off. The deadline is kept here instead: the abort
// signal replaces the client's own and ends a body read too, and the race
// settles the promise even on a version that ignores the signal.
async function discoveryRequest(path: string, cluster: string): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error('Request timed out'), { status: 408 }));
    }, DISCOVERY_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      ApiProxy.request(
        path,
        { cluster, timeout: DISCOVERY_TIMEOUT_MS, signal: controller.signal },
        false,
        true
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function discoveryPath(groupVersion: string): string {
  // The core group is served at /api/v1; every other group lives under /apis.
  return groupVersion.includes('/') ? `/apis/${groupVersion}` : `/api/${groupVersion}`;
}

// Which group/versions the cluster serves at all. Asked before anything else,
// because requesting the resource list of a group it does not serve is itself
// a 404.
async function fetchGroupVersions(cluster: string): Promise<Set<string>> {
  const groupList = (await discoveryRequest('/apis', cluster)) as ApiGroupList;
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
  error?: unknown;
}

// Reads one group/version's resources, which supply the plural and scope.
async function fetchResources(
  cluster: string,
  groupVersion: string
): Promise<ResolvedGroupVersion> {
  const served = new Map<string, ServedKind>();
  let list: ApiResourceList;
  try {
    list = (await discoveryRequest(discoveryPath(groupVersion), cluster)) as ApiResourceList;
  } catch (err) {
    // One group failing must not discard what the others answered.
    return { groupVersion, served, failed: true, error: err };
  }

  const separator = groupVersion.lastIndexOf('/');
  const group = separator === -1 ? '' : groupVersion.slice(0, separator);
  const version = separator === -1 ? groupVersion : groupVersion.slice(separator + 1);
  for (const resource of list.resources ?? []) {
    // Subresources are reported as "pods/status" and are not listable.
    if (!resource.name || !resource.kind || resource.name.includes('/')) {
      continue;
    }
    served.set(servedKindKey(group, version, resource.kind), {
      plural: resource.name,
      namespaced: resource.namespaced !== false,
    });
  }
  return { groupVersion, served, failed: false };
}

// Short, since an API group can be installed while the page is open, and so
// can a CRD of a group that already answered: a requested kind it did not list
// is asked about again on the same clock.
const MISSING_GROUP_TTL_MS = 30_000;
// A group that is listed but whose resources did not answer is retried on its
// own, shorter clock, unless the cluster refused it.
const FAILED_GROUP_RETRY_MS = 15_000;

interface GroupVersionsRequest {
  sequence: number;
  // The promise rather than its result, so concurrent runs share it.
  promise: Promise<Set<string>>;
}

interface DiscoveryCache {
  cluster: string;
  groupVersions: GroupVersionsRequest | null;
  // The last answer that succeeded, kept apart from the current request so
  // every failed refresh can fall back to it.
  lastGroupVersions: Set<string> | null;
  sequence: number;
  served: Map<string, ServedKind>;
  failed: Set<string>;
  errors: Map<string, unknown>;
  // Failed group/versions whose error is the group list's, not their own: they
  // were never asked, so clearing them waits on the group list answering.
  inherited: Set<string>;
  pending: Map<string, Promise<void>>;
  asked: Set<string>;
  // When each asked group/version's resources were last read.
  askedAt: Map<string, number>;
  // Group/versions the cluster did not list, and when. Entries expire, since
  // the group may be installed later.
  missing: Map<string, number>;
}

function newCache(cluster: string): DiscoveryCache {
  return {
    cluster,
    groupVersions: null,
    lastGroupVersions: null,
    sequence: 0,
    served: new Map(),
    failed: new Set(),
    errors: new Map(),
    inherited: new Set(),
    pending: new Map(),
    asked: new Set(),
    askedAt: new Map(),
    missing: new Map(),
  };
}

// Forgets the kinds one group/version served. A served key is the group/version
// and the kind joined by a slash, and a kind never contains one.
function dropServedKinds(runCache: DiscoveryCache, groupVersion: string) {
  for (const key of [...runCache.served.keys()]) {
    if (key.slice(0, key.lastIndexOf('/')) === groupVersion) {
      runCache.served.delete(key);
    }
  }
}

function requestGroupVersions(runCache: DiscoveryCache, cluster: string): GroupVersionsRequest {
  const request: GroupVersionsRequest = {
    sequence: ++runCache.sequence,
    // Not cached on failure, or one hiccup would stop every later wave asking.
    promise: fetchGroupVersions(cluster).then(
      groupVersions => {
        runCache.lastGroupVersions = groupVersions;
        return groupVersions;
      },
      (err: unknown) => {
        if (runCache.groupVersions === request) {
          runCache.groupVersions = null;
        }
        throw err;
      }
    ),
  };
  runCache.groupVersions = request;
  return request;
}

// Reports which of the given kinds the cluster serves, since listing one it
// does not costs a 404 retried with backoff. Per kind rather than per group:
// kubeflow.org/v1 is served, but MPIJob lives in v2beta1.
export function useServedKinds(
  cluster: string,
  kinds: (GroupVersionKind | undefined)[],
  // Bumped by the caller to discover again from scratch: the cache is dropped.
  attempt = 0
): UseServedKindsResult {
  const [served, setServed] = useState<Map<string, ServedKind> | null>(null);
  const [failedGroupVersions, setFailedGroupVersions] = useState<Set<string>>(new Set());
  const [groupVersionErrors, setGroupVersionErrors] = useState<Map<string, unknown>>(new Map());
  const [answeredGroupVersions, setAnsweredGroupVersions] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  // Bumped by the timer that re-runs the effect while the requested groups stay
  // the same: when an absent group's answer expires, when a group that answered
  // is due to be read again, and when a failed group is due a retry.
  const [recheck, setRecheck] = useState(0);
  const lastRun = useRef({ cluster: '', requested: '', recheck: 0 });

  // Definitions arrive in waves, the catalog first and the cluster's own CRs
  // after, so the kind set grows and this effect re-runs, often before the
  // first run has finished. Keeping what the cluster answered, and sharing the
  // in-flight promise per group/version, means a later run asks only about
  // what is new instead of repeating /apis and every group.
  const cache = useRef<DiscoveryCache>(newCache(''));
  const lastAttempt = useRef(attempt);

  // The caller rebuilds its kinds array every render, so the effect keys off
  // the group/versions and kinds it needs rather than the array's identity.
  const requestedKinds = [
    ...new Set(
      kinds.filter(kind => !!kind).map(kind => servedKindKey(kind.group, kind.version, kind.kind))
    ),
  ]
    .sort()
    .join(',');
  const requested = [
    ...new Set(kinds.filter(kind => !!kind).map(kind => groupVersionOf(kind.group, kind.version))),
  ]
    .sort()
    .join(',');

  // Keyed by cluster too: plurals and scope are answered per cluster.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      cancelled = true;
      clearTimeout(timer);
    };

    // A new attempt starts over, so a group answered as absent a moment ago is
    // asked about again instead of waiting out its expiry.
    const attemptChanged = lastAttempt.current !== attempt;
    lastAttempt.current = attempt;
    if (cache.current.cluster !== cluster || attemptChanged) {
      // Another cluster's answers describe different paths entirely.
      cache.current = newCache(cluster);
      setServed(null);
      setFailedGroupVersions(new Set());
      setGroupVersionErrors(new Map());
      setAnsweredGroupVersions(new Set());
    }
    setError(null);

    // Captured once, so a late answer writes into the cache its request was
    // made against. Reading cache.current in the continuation would let a
    // previous cluster's answer land in the cache of whatever is current by
    // the time it resolves.
    const runCache = cache.current;
    const runSequence = ++runCache.sequence;
    const timerRecheck =
      lastRun.current.cluster === cluster &&
      lastRun.current.requested === requested &&
      lastRun.current.recheck !== recheck;
    lastRun.current = { cluster, requested, recheck };

    if (cluster === '' || requested === '') {
      // Nothing to ask: settle rather than wait on a request never made. With
      // nothing requested nothing is failing either, whatever the cache kept.
      setFailedGroupVersions(new Set());
      setGroupVersionErrors(new Map());
      setLoading(false);
      return;
    }

    const wanted = requested.split(',');
    // Group/versions the cluster answered: resolved, or listed as not served.
    // Failures are reported for the group/versions still requested only: the
    // cache keeps the others, but a definition that is gone no longer fails.
    const publish = () => {
      if (!cancelled) {
        setServed(new Map(runCache.served));
        // A group that answered before is failed only while a requested kind is
        // still missing from its answer: that is all its refresh could change.
        const reported = (gv: string) =>
          wanted.includes(gv) && (!runCache.asked.has(gv) || lacksRequestedKind(gv));
        setFailedGroupVersions(new Set([...runCache.failed].filter(reported)));
        setGroupVersionErrors(new Map([...runCache.errors].filter(([gv]) => reported(gv))));
        setAnsweredGroupVersions(new Set([...runCache.asked, ...runCache.missing.keys()]));
      }
    };

    // A group that answered without a kind asked for may have gained its CRD
    // since, which only reading its resources again can tell.
    const requestedKindKeys = requestedKinds.split(',');
    const lacksRequestedKind = (groupVersion: string) =>
      requestedKindKeys.some(
        key => key.slice(0, key.lastIndexOf('/')) === groupVersion && !runCache.served.has(key)
      );
    // A refusal is the user's permissions, so asking again only sends the same
    // denied request. It waits for a new attempt or cluster instead. A refusal
    // of the group list is not the group's own, and ends when the list answers.
    const refused = (groupVersion: string) =>
      runCache.failed.has(groupVersion) &&
      !runCache.inherited.has(groupVersion) &&
      isForbidden(runCache.errors.get(groupVersion));
    const kindRecheckAt = (groupVersion: string): number | undefined =>
      runCache.asked.has(groupVersion) && lacksRequestedKind(groupVersion) && !refused(groupVersion)
        ? (runCache.askedAt.get(groupVersion) ?? 0) + MISSING_GROUP_TTL_MS
        : undefined;
    const scheduleRecheck = () => {
      const expiries = wanted
        .map(groupVersion => runCache.missing.get(groupVersion))
        .filter(missingSince => missingSince !== undefined)
        .map(missingSince => missingSince + MISSING_GROUP_TTL_MS - Date.now());
      for (const groupVersion of wanted) {
        const at = kindRecheckAt(groupVersion);
        if (at !== undefined) {
          expiries.push(at - Date.now());
        }
      }
      // A group that answered before waits out the clock above instead.
      if (
        wanted.some(
          groupVersion =>
            runCache.failed.has(groupVersion) &&
            !runCache.asked.has(groupVersion) &&
            !refused(groupVersion)
        )
      ) {
        expiries.push(FAILED_GROUP_RETRY_MS);
      }
      if (expiries.length > 0) {
        timer = setTimeout(() => setRecheck(n => n + 1), Math.max(0, Math.min(...expiries)));
      }
    };
    const now = Date.now();
    const outstanding = wanted.filter(groupVersion => {
      if (refused(groupVersion)) {
        return false;
      }
      const missingSince = runCache.missing.get(groupVersion);
      const kindRecheck = kindRecheckAt(groupVersion);
      return runCache.asked.has(groupVersion)
        ? kindRecheck !== undefined && now >= kindRecheck
        : missingSince === undefined || now - missingSince >= MISSING_GROUP_TTL_MS;
    });
    if (outstanding.length === 0) {
      publish();
      setLoading(false);
      scheduleRecheck();
      return cleanup;
    }
    // A timer-only recheck keeps the rows already shown instead of flashing
    // them away while discovery runs again.
    if (!timerRecheck) {
      setLoading(true);
    }

    (async () => {
      let request = runCache.groupVersions ?? requestGroupVersions(runCache, cluster);
      let groupVersions: Set<string>;
      let refreshFailed = false;
      // Why the refresh failed, which a group it cannot vouch for inherits: a
      // 403 is a refusal, not a fault.
      let refreshError: unknown;
      try {
        groupVersions = await request.promise;
      } catch (err) {
        // The earlier answer is still usable, so only the groups it cannot
        // vouch for are reported, not the whole discovery.
        if (!runCache.lastGroupVersions) {
          throw err;
        }
        groupVersions = runCache.lastGroupVersions;
        refreshFailed = true;
        refreshError = err;
      }
      // An answer older than this run may predate an install, so refresh it
      // before treating the group as absent. Concurrent runs share the refresh.
      if (
        !refreshFailed &&
        request.sequence < runSequence &&
        outstanding.some(gv => !groupVersions.has(gv))
      ) {
        request =
          runCache.groupVersions && runCache.groupVersions.sequence > runSequence
            ? runCache.groupVersions
            : requestGroupVersions(runCache, cluster);
        try {
          groupVersions = await request.promise;
        } catch (err) {
          refreshFailed = true;
          refreshError = err;
        }
      }

      if (!refreshFailed) {
        // The group list answered, so what it failed to vouch for earlier is no
        // longer failing. A group that needs reading is failed again below, with
        // its own error.
        for (const groupVersion of runCache.inherited) {
          runCache.failed.delete(groupVersion);
          runCache.errors.delete(groupVersion);
        }
        runCache.inherited.clear();

        // A group the cluster listed before and no longer does has lost its CRDs,
        // whichever group asked for this answer. Only a successful answer says
        // so: a failed one proves nothing about what is installed. Its time is
        // set here, once, since it is no longer asked and later answers leave it
        // alone.
        let removed = false;
        for (const groupVersion of new Set([
          ...runCache.asked,
          ...runCache.pending.keys(),
          ...runCache.failed,
        ])) {
          if (groupVersions.has(groupVersion)) {
            continue;
          }
          removed = true;
          runCache.asked.delete(groupVersion);
          runCache.askedAt.delete(groupVersion);
          // A read still in flight must not put the kinds back.
          runCache.pending.delete(groupVersion);
          runCache.failed.delete(groupVersion);
          runCache.errors.delete(groupVersion);
          dropServedKinds(runCache, groupVersion);
          runCache.missing.set(groupVersion, Date.now());
        }
        if (removed) {
          publish();
        }
      }

      await Promise.all(
        outstanding.map(groupVersion => {
          const inFlight = runCache.pending.get(groupVersion);
          if (inFlight) {
            // Every run publishes for itself: the run that started the request
            // may be cancelled by now, and its publish would then do nothing.
            return inFlight.then(publish);
          }
          // A group the cluster does not serve is answered too: it contributes
          // no kinds, and asking would be the 404 this exists to avoid.
          if (!groupVersions.has(groupVersion)) {
            if (refreshFailed) {
              // An expired missing entry would otherwise schedule an
              // immediate recheck, ahead of the failure retry clock.
              runCache.missing.delete(groupVersion);
              runCache.failed.add(groupVersion);
              runCache.errors.set(groupVersion, refreshError);
              runCache.inherited.add(groupVersion);
              // A group that answered before stays due while its time is old, so
              // without a new time every pass would schedule the next at once.
              if (runCache.asked.has(groupVersion)) {
                runCache.askedAt.set(groupVersion, Date.now());
              }
            } else {
              runCache.failed.delete(groupVersion);
              runCache.errors.delete(groupVersion);
              // The cluster no longer lists a group it listed before, so what
              // was known about it is gone: its kinds stop reading as served,
              // and leaving it as asked with an old time would have it due
              // again at once, over and over, instead of after the interval.
              runCache.asked.delete(groupVersion);
              runCache.askedAt.delete(groupVersion);
              dropServedKinds(runCache, groupVersion);
              runCache.missing.set(groupVersion, Date.now());
            }
            publish();
            return Promise.resolve();
          }
          // Listed now, so no longer absent, even if its resources fail below.
          runCache.missing.delete(groupVersion);
          const resolving: Promise<void> = fetchResources(cluster, groupVersion).then(resolved => {
            if (runCache.pending.get(groupVersion) !== resolving) {
              // The group was confirmed removed while this read was in flight.
              return;
            }
            runCache.pending.delete(groupVersion);
            if (resolved.failed) {
              // Kept, and retried later, rather than silence passing for an
              // answer. For a group that answered before, what it served stays
              // served, but a kind it lacked is now unknown rather than absent,
              // and its next try waits out the clock again.
              if (runCache.asked.has(groupVersion)) {
                runCache.askedAt.set(groupVersion, Date.now());
              }
              runCache.failed.add(groupVersion);
              runCache.errors.set(groupVersion, resolved.error);
              runCache.inherited.delete(groupVersion);
              return;
            }
            runCache.failed.delete(groupVersion);
            runCache.errors.delete(groupVersion);
            runCache.missing.delete(groupVersion);
            runCache.asked.add(groupVersion);
            runCache.askedAt.set(groupVersion, Date.now());
            // A read replaces what this group/version served before, so a kind
            // whose CRD is gone stops reading as served. Other group/versions
            // keep their entries, and a failed read never gets here.
            dropServedKinds(runCache, groupVersion);
            for (const [key, value] of resolved.served) {
              runCache.served.set(key, value);
            }
          });
          runCache.pending.set(groupVersion, resolving);
          return resolving.then(publish);
        })
      );
    })()
      .then(() => {
        if (!cancelled) {
          publish();
          scheduleRecheck();
        }
      })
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

    return cleanup;
  }, [cluster, requested, requestedKinds, recheck, attempt]);

  // Changes identity only when one of the six does, so a caller can depend on
  // the object whole instead of naming each field.
  return useMemo(
    () => ({
      served,
      failedGroupVersions,
      groupVersionErrors,
      answeredGroupVersions,
      loading,
      error,
    }),
    [served, failedGroupVersions, groupVersionErrors, answeredGroupVersions, loading, error]
  );
}
