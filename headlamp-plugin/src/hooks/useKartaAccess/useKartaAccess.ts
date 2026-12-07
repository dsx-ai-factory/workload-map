// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { accessKey, type KartaAccess } from '../../components/definitionName/KartaAccessContext';
import { type CheckState, reviewState } from '../../lib/karta/accessReview';
import { KartaCR } from '../../lib/karta/definitions';

const MAX_IN_FLIGHT = 6;

// One SelfSubjectAccessReview per cluster and name. A denial is kept; a failed check is asked
// again once its cluster is retried. At most MAX_IN_FLIGHT reviews run at once.
// A cluster leaving the selection ends its visit: its queued checks never start and the
// answers still in flight are ignored, so a later visit only hears its own.
export function useKartaAccess(
  clusters: readonly string[],
  attempts?: ReadonlyMap<string, number>
): KartaAccess {
  const [states, setStates] = useState<ReadonlyMap<string, CheckState>>(new Map());
  const statesRef = useRef(states);
  statesRef.current = states;
  const asking = useRef(new Set<string>());
  const waiting = useRef<(() => void)[]>([]);
  const running = useRef(0);
  const visits = useRef(new Map<string, number>());
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      waiting.current = [];
    };
  }, []);

  const request = useCallback((cluster: string, name: string) => {
    const key = accessKey(cluster, name);
    if (statesRef.current.has(key) || asking.current.has(key)) {
      return;
    }
    asking.current.add(key);
    const visit = visits.current.get(cluster) ?? 0;
    const current = () => active.current && (visits.current.get(cluster) ?? 0) === visit;
    const next = () => {
      const start = waiting.current.shift();
      if (start) {
        start();
      }
    };
    const start = () => {
      if (!current()) {
        next();
        return;
      }
      running.current++;
      Promise.resolve()
        .then(() => KartaCR.getAuthorization('get', { name }, cluster))
        .then(reviewState, (): CheckState => 'failed')
        .then(state => {
          running.current--;
          if (current()) {
            asking.current.delete(key);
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
  const previousSelected = useRef(new Set<string>());
  useEffect(() => {
    const retried = new Set(
      [...(attempts ?? [])]
        .filter(([cluster, attempt]) => lastAttempts.current?.get(cluster) !== attempt)
        .map(([cluster]) => cluster)
    );
    lastAttempts.current = attempts;
    const stillSelected = new Set(selected ? selected.split('\n') : []);
    for (const cluster of previousSelected.current) {
      if (!stillSelected.has(cluster)) {
        visits.current.set(cluster, (visits.current.get(cluster) ?? 0) + 1);
        for (const key of asking.current) {
          if ((JSON.parse(key) as [string, string])[0] === cluster) {
            asking.current.delete(key);
          }
        }
      }
    }
    previousSelected.current = stillSelected;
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
