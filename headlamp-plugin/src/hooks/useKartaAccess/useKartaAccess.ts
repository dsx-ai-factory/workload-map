// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { accessKey, type KartaAccess } from '../../components/definitionName/KartaAccessContext';
import { type CheckState, reviewState } from '../../lib/karta/accessReview';
import { KartaCR } from '../../lib/karta/definitions';

const MAX_IN_FLIGHT = 6;

// One SelfSubjectAccessReview per cluster and name. A denial is kept; a failed check is asked
// again once its cluster is retried. At most MAX_IN_FLIGHT reviews run at once.
export function useKartaAccess(
  clusters: readonly string[],
  attempts?: ReadonlyMap<string, number>
): KartaAccess {
  const [states, setStates] = useState<ReadonlyMap<string, CheckState>>(new Map());
  const statesRef = useRef(states);
  statesRef.current = states;
  const asking = useRef(new Set<string>());
  const selectedRef = useRef(new Set(clusters));
  selectedRef.current = new Set(clusters);
  const waiting = useRef<(() => void)[]>([]);
  const running = useRef(0);

  const request = useCallback((cluster: string, name: string) => {
    const key = accessKey(cluster, name);
    if (statesRef.current.has(key) || asking.current.has(key)) {
      return;
    }
    asking.current.add(key);
    const next = () => {
      const start = waiting.current.shift();
      if (start) {
        start();
      }
    };
    const start = () => {
      running.current++;
      Promise.resolve()
        .then(() => KartaCR.getAuthorization('get', { name }, cluster))
        .then(reviewState, (): CheckState => 'failed')
        .then(state => {
          asking.current.delete(key);
          running.current--;
          // A cluster deselected meanwhile is asked afresh when it comes back.
          if (selectedRef.current.has(cluster)) {
            setStates(previous => new Map(previous).set(key, state));
          }
          next();
        });
    };
    if (running.current < MAX_IN_FLIGHT) {
      start();
    } else {
      waiting.current.push(start);
    }
  }, []);

  // Permissions may change while a cluster is unselected; a retry drops its failed checks.
  const selected = clusters.join('\n');
  const lastAttempts = useRef(attempts);
  useEffect(() => {
    const retried = new Set(
      [...(attempts ?? [])]
        .filter(([cluster, attempt]) => lastAttempts.current?.get(cluster) !== attempt)
        .map(([cluster]) => cluster)
    );
    lastAttempts.current = attempts;
    const stillSelected = new Set(selected ? selected.split('\n') : []);
    setStates(previous => {
      const kept = [...previous].filter(([key, state]) => {
        const [cluster] = JSON.parse(key) as [string, string];
        return stillSelected.has(cluster) && !(state === 'failed' && retried.has(cluster));
      });
      return kept.length === previous.size ? previous : new Map(kept);
    });
  }, [selected, attempts]);

  return useMemo(() => ({ states, request }), [states, request]);
}
