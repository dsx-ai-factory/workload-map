// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  kindDiscovery,
  type ServedKind,
  useServedKinds,
} from '../../hooks/useServedKinds/useServedKinds';
import type { Definition } from '../../k8s/definitions';
import { gvkKey } from '../../k8s/gvkKey';
import { isForbidden } from '../../k8s/isForbidden';
import { makeWorkloadClass } from '../../k8s/workloads';
import type {
  GroupVersionKind,
  Owner,
  Pod,
  PodAttribution,
  Workload,
  WorkloadTree,
} from '../../lib/karta/karta.types';
import { attributePods } from '../../lib/karta/kartaUtil';
import { ownerKindsNeeded } from './ownerKinds';
import { type PodsTileState, WorkloadVitals } from './WorkloadVitals';

// The same clock the workload itself is read on, so the tiles move together.
export const PODS_REFRESH_INTERVAL_MS = 10_000;

interface WorkloadPodsProps {
  cluster: string;
  // The workload's namespace. Undefined for a cluster-scoped workload, whose
  // pods may live in any namespace.
  namespace?: string;
  definition: Definition;
  workload: Workload;
  tree: WorkloadTree | null;
  treeError?: string;
  creationTimestamp?: string;
  phases: string[];
  statusError?: string;
  statusPending?: boolean;
}

interface OwnerList {
  items: Owner[];
  // The list failed, so chains through this kind end early and the count may
  // be low. The kind still counts as read: asking again on every render would
  // not change a refusal.
  failed: boolean;
  signature: string;
}

function signatureOf(objects: readonly { metadata: { uid?: string; resourceVersion?: string } }[]) {
  return objects
    .map(object => `${object.metadata.uid ?? ''}@${object.metadata.resourceVersion ?? ''}`)
    .join(',');
}

// The vitals row with its pods tile read from the cluster: the namespace's
// pods, plus the owners their controller chains pass through, read one kind
// at a time until every chain reaches the workload or ends. Only then is the
// attribution worked out, so a tile never shows a count that is still missing
// the owners of half its pods.
export function WorkloadPods({
  cluster,
  namespace,
  definition,
  workload,
  tree,
  treeError,
  creationTimestamp,
  phases,
  statusError,
  statusPending,
}: WorkloadPodsProps) {
  const [podItems, podError] = K8s.ResourceClasses.Pod.useList({
    cluster,
    namespace,
    refetchInterval: PODS_REFRESH_INTERVAL_MS,
  });
  const pods = useMemo(
    () => (podItems ? podItems.map(item => item.jsonData as unknown as Pod) : null),
    [podItems]
  );

  const [ownerLists, setOwnerLists] = useState<ReadonlyMap<string, OwnerList>>(new Map());
  const reportOwners = useCallback((key: string, list: OwnerList) => {
    setOwnerLists(previous => {
      if (previous.get(key)?.signature === list.signature) {
        return previous;
      }
      const next = new Map(previous);
      next.set(key, list);
      return next;
    });
  }, []);

  const owners = useMemo(() => [...ownerLists.values()].flatMap(list => list.items), [ownerLists]);
  const knownUids = useMemo(() => {
    const uids = new Set<string>();
    for (const object of [...(pods ?? []), ...owners]) {
      if (object.metadata.uid) {
        uids.add(object.metadata.uid);
      }
    }
    return uids;
  }, [pods, owners]);

  // A workload that is itself a pod needs no owner chain: the pod list already
  // holds it, and attribution matches it by name.
  const needed =
    pods && workload.kind !== 'Pod'
      ? ownerKindsNeeded([...pods, ...owners], knownUids, workload.metadata.uid).filter(
          kind => !ownerLists.has(gvkKey(kind))
        )
      : [];
  // Once a kind is subscribed its fetcher stays mounted, even after its first
  // list resolves it out of `needed`: new pods can reference owners created
  // after that first read, and a transient list error needs the refetch to
  // recover. Unmounting would freeze the owner list while pods keep updating.
  const [subscribed, setSubscribed] = useState<ReadonlyMap<string, GroupVersionKind>>(new Map());
  useEffect(() => {
    setSubscribed(previous => {
      const fresh = needed.filter(kind => !previous.has(gvkKey(kind)));
      if (fresh.length === 0) {
        return previous;
      }
      const next = new Map(previous);
      for (const kind of fresh) {
        next.set(gvkKey(kind), kind);
      }
      return next;
    });
    // `needed` is rebuilt each render; its kind keys are the stable input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needed.map(kind => gvkKey(kind)).join(',')]);
  // A different workload, cluster or namespace starts its owner reads over:
  // kinds subscribed for the previous one must not keep listing here.
  const scope = [cluster, namespace ?? '', workload.metadata.uid ?? workload.metadata.name].join(
    '|'
  );
  const [previousScope, setPreviousScope] = useState(scope);
  if (scope !== previousScope) {
    setPreviousScope(scope);
    setSubscribed(new Map());
    setOwnerLists(new Map());
  }
  const subscribedKinds = useMemo(() => [...subscribed.values()], [subscribed]);
  const discovery = useServedKinds(cluster, [...needed, ...subscribedKinds]);
  const fetchable = subscribedKinds.flatMap(kind => {
    const found = kindDiscovery(discovery, kind);
    return found.phase === 'served' ? [{ kind, served: found.served }] : [];
  });
  // Settled when every kind still needed is known to be missing or refused by
  // discovery: its chains end there, and waiting would never end.
  const ownersSettled =
    pods !== null &&
    needed.every(kind => {
      const found = kindDiscovery(discovery, kind);
      return found.phase === 'missing' || found.phase === 'failed';
    });
  const ownersFailed =
    [...ownerLists.values()].some(list => list.failed) ||
    needed.some(kind => kindDiscovery(discovery, kind).phase !== 'missing' && ownersSettled);

  const [attribution, setAttribution] = useState<{
    signature: string;
    result?: PodAttribution;
    error?: string;
  } | null>(null);
  const latest = useRef({ definition, workload, tree });
  latest.current = { definition, workload, tree };

  // The tree carries no revision of its own, so count its rebuilds by
  // identity: attribution run against an earlier tree must not pair its
  // counts with a newer component list.
  const treeRevision = useRef<{ tree: WorkloadTree | null; revision: number }>({
    tree: null,
    revision: 0,
  });
  if (treeRevision.current.tree !== tree) {
    treeRevision.current = { tree, revision: treeRevision.current.revision + 1 };
  }

  const definitionVersion = [
    definition.origin,
    definition.karta.metadata.name,
    definition.karta.metadata.resourceVersion ?? '',
  ].join('/');
  const inputSignature =
    pods && tree && ownersSettled
      ? [
          definitionVersion,
          treeRevision.current.revision,
          workload.metadata.uid ?? workload.metadata.name,
          workload.metadata.resourceVersion ?? '',
          signatureOf(pods),
          signatureOf(owners),
          // A failed owner read and its recovery can both leave the owner
          // list empty, so the failure itself is part of the input: without
          // it the cached warning would survive the recovery.
          ownersFailed ? 'owners-failed' : 'owners-read',
        ].join('|')
      : null;

  useEffect(() => {
    if (!inputSignature || !pods) {
      return;
    }
    const {
      definition: currentDefinition,
      workload: currentWorkload,
      tree: currentTree,
    } = latest.current;
    if (!currentTree) {
      return;
    }
    let cancelled = false;
    attributePods(currentDefinition.karta, currentTree, pods, currentWorkload, owners).then(
      attributed => {
        if (!cancelled) {
          const result =
            ownersFailed && attributed.Warnings.length === 0
              ? {
                  ...attributed,
                  Warnings: ['some pod owners could not be read, so pod counts may be low'],
                }
              : attributed;
          setAttribution({ signature: inputSignature, result });
        }
      },
      (attributionError: unknown) => {
        if (!cancelled) {
          setAttribution({
            signature: inputSignature,
            error:
              attributionError instanceof Error
                ? attributionError.message
                : String(attributionError),
          });
        }
      }
    );
    return () => {
      cancelled = true;
    };
    // pods and owners are read through the signature: a new list with the same
    // versions is the same input, and rerunning would only repaint the tile.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inputSignature]);

  let podsTile: PodsTileState;
  if (podError) {
    podsTile = {
      error: isForbidden(podError) ? 'not allowed to list pods' : 'pods could not be listed',
    };
  } else if (treeError) {
    podsTile = { error: 'status unavailable' };
  } else if (attribution && attribution.signature === inputSignature && attribution.result) {
    podsTile = {
      attribution: attribution.result,
      components: [...new Set((tree?.Children ?? []).map(component => component.Name))],
    };
  } else if (attribution && attribution.signature === inputSignature && attribution.error) {
    podsTile = { error: 'pod attribution unavailable' };
  } else {
    podsTile = { pending: true };
  }

  return (
    <>
      {fetchable.map(({ kind, served }) => (
        <OwnerFetcher
          key={gvkKey(kind)}
          cluster={cluster}
          namespace={namespace}
          kind={kind}
          served={served}
          onOwners={reportOwners}
        />
      ))}
      <WorkloadVitals
        creationTimestamp={creationTimestamp}
        phases={phases}
        statusError={statusError}
        statusPending={statusPending}
        pods={podsTile}
      />
    </>
  );
}

interface OwnerFetcherProps {
  cluster: string;
  namespace?: string;
  kind: GroupVersionKind;
  served: ServedKind;
  onOwners: (key: string, list: OwnerList) => void;
}

// One per owner kind: the kinds are known only from the pods' owner
// references, so each needs its own useList(), which the Rules of Hooks forbid
// in a loop. Renders nothing.
function OwnerFetcher({ cluster, namespace, kind, served, onOwners }: OwnerFetcherProps) {
  const ResourceClass = useMemo(
    () => makeWorkloadClass(kind, served.plural, served.namespaced),
    [kind, served.plural, served.namespaced]
  );
  const [items, error] = ResourceClass.useList({
    cluster,
    namespace: served.namespaced ? namespace : undefined,
    refetchInterval: PODS_REFRESH_INTERVAL_MS,
  });

  const key = gvkKey(kind);
  useEffect(() => {
    if (error) {
      onOwners(key, { items: [], failed: true, signature: `error:${error.message}` });
    } else if (items) {
      const owners = items.map(item => item.jsonData as Owner);
      onOwners(key, { items: owners, failed: false, signature: signatureOf(owners) });
    }
  }, [key, items, error, onOwners]);

  return null;
}
