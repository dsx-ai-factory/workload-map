// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useEffect, useRef, useState } from 'react';
import { clusterRequest } from '../../k8s/clusterRequest';
import type { Definition } from '../../k8s/definitions';
import { loadPodsAndOwners, type ReadTimings, type ResourceCache } from '../../k8s/podOwners';
import type { PodAttribution, Workload, WorkloadTree } from '../../lib/karta/karta.types';
import { attributePods } from '../../lib/karta/kartaUtil';

export interface UsePodAttributionResult {
  // Null until the first read lands, while off, and when it failed.
  attribution: PodAttribution | null;
  // Owner reads that failed: the pods may be incomplete.
  warnings: string[];
  // The node each listed pod runs on, by namespace/name. A pod that is not
  // scheduled has none.
  nodeNames: Record<string, string>;
  error?: string;
  loading: boolean;
  // Where the time of the read behind this result went. A later read that finds
  // the same pods keeps the result, and so these numbers.
  timings?: ReadTimings & { attributeMs: number };
}

const OFF: UsePodAttributionResult = {
  attribution: null,
  warnings: [],
  nodeNames: {},
  loading: false,
};

const LOADING: UsePodAttributionResult = { ...OFF, loading: true };

interface PodAttributionParams {
  cluster: string;
  // Absent for a workload that is not namespaced, which has no pods to list.
  namespace: string | undefined;
  definition: Definition;
  workload: Workload | undefined;
  tree: WorkloadTree | null;
  enabled: boolean;
  intervalMs: number;
}

// The pods of one workload, attributed to the components and instances of its
// tree. Nothing is read while off, since listing the pods and their owners is
// the costly part of the page. Once on, the pods are read again at an interval,
// as the workload is, because a pod list watch is not kept for the owners. A
// read that is still running is never joined by another: the next tick is
// skipped, and a new tree queues one read that runs when the current one ends.
export function usePodAttribution({
  cluster,
  namespace,
  definition,
  workload,
  tree,
  enabled,
  intervalMs,
}: PodAttributionParams): UsePodAttributionResult {
  const [state, setState] = useState<{
    uid: string;
    result: UsePodAttributionResult;
    // What the result holds, to tell a read that found the same from one that did not.
    signature?: string;
  } | null>(null);
  // Read through a ref: the definition is rebuilt every render, so as a
  // dependency it would restart the reads forever, and the tree changes with
  // every version of the workload, which would cancel a read that is running.
  const latest = useRef({ definition, workload, tree });
  latest.current = { definition, workload, tree };
  // What the tree read last held. The tree is rebuilt on every refetch of the
  // workload, so only a change of content asks for another read.
  const readTree = useRef<string>('');
  const refresh = useRef<(() => void) | null>(null);

  const uid = workload?.metadata?.uid;
  const active = enabled && !!namespace && !!tree && !!workload;

  useEffect(() => {
    if (!active || !namespace) {
      // What was read belongs to the time the toggle was on, and must not show
      // as current when it is turned on again.
      setState(null);
      return;
    }
    let cancelled = false;
    let inFlight = false;
    let queued = false;
    const resources: ResourceCache = new Map();
    readTree.current = JSON.stringify(latest.current.tree);

    const read = async (queue: boolean) => {
      const {
        definition: currentDefinition,
        workload: current,
        tree: currentTree,
      } = latest.current;
      if (!current || !currentTree) {
        return;
      }
      if (inFlight) {
        queued = queued || queue;
        return;
      }
      inFlight = true;
      try {
        const { pods, owners, warnings, timings } = await loadPodsAndOwners(
          path => clusterRequest(path, cluster),
          namespace,
          current.metadata.uid,
          resources
        );
        const attributing = performance.now();
        const attribution = await attributePods(
          currentDefinition.karta,
          currentTree,
          pods,
          current,
          owners
        );
        if (!cancelled) {
          const nodeNames: Record<string, string> = {};
          for (const pod of pods) {
            const nodeName = (pod.spec as { nodeName?: string } | undefined)?.nodeName;
            if (nodeName) {
              nodeNames[`${pod.metadata.namespace ?? ''}/${pod.metadata.name}`] = nodeName;
            }
          }
          const result = {
            attribution,
            warnings,
            nodeNames,
            loading: false,
            timings: { ...timings, attributeMs: Math.round(performance.now() - attributing) },
          };
          // The timings differ on every read, so they are left out of what tells
          // one result from another.
          const signature = JSON.stringify({ ...result, timings: undefined });
          // A read that finds what is shown already keeps the state as it is, so
          // the map is not built and laid out again for nothing.
          setState(previous =>
            previous?.uid === (uid ?? '') && previous.signature === signature
              ? previous
              : { uid: uid ?? '', result, signature }
          );
        }
      } catch (failure) {
        if (!cancelled) {
          const error = failure instanceof Error ? failure.message : String(failure);
          // One failed read must not empty the map: the pods of the last good
          // read stay, with the error beside them, until the next read lands.
          setState(previous => ({
            uid: uid ?? '',
            result: {
              ...(previous?.uid === (uid ?? '') ? previous.result : OFF),
              loading: false,
              error,
            },
          }));
        }
      } finally {
        inFlight = false;
        if (queued && !cancelled) {
          queued = false;
          read(false);
        }
      }
    };

    refresh.current = () => read(true);
    read(false);
    const timer = setInterval(() => read(false), intervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
      refresh.current = null;
    };
  }, [active, cluster, namespace, uid, intervalMs]);

  // A new version of the workload has a new tree, and the pods are read again
  // against it without waiting for the next tick.
  useEffect(() => {
    const signature = JSON.stringify(tree);
    if (readTree.current !== signature) {
      readTree.current = signature;
      refresh.current?.();
    }
  }, [tree]);

  if (!active) {
    return OFF;
  }
  // A read that belongs to another workload is not this one's.
  if (state && state.uid === (uid ?? '')) {
    return state.result;
  }
  return LOADING;
}
