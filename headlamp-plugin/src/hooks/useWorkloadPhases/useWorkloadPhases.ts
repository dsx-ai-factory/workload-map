// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useEffect, useMemo, useRef, useState } from 'react';
import type { Definition } from '../../lib/karta/definitions';
import type { Workload } from '../../lib/karta/karta.types';
import { evaluatePhases } from '../../lib/karta/kartaUtil';

export interface WorkloadPhases {
  phases: string[];
  // Set when the status could not be evaluated, in which case phases is empty
  // rather than holding the last known result.
  error?: string;
  // True until the workload's own status has been evaluated. A settled status
  // can hold no phases at all, so an empty list does not tell the two apart.
  pending?: boolean;
}

const NONE = { uid: '', phases: [] as string[], settled: false };
const NO_PHASES: WorkloadPhases = { phases: [], pending: true };

// The status of one workload through its definition. The engine is a WASM
// call, so it reruns only for a new version of the workload or of the
// definition. The result belongs to one object, told by its UID: a workload
// deleted and re-created under the same name is another object, so the result
// of the first is never returned for the second, and it is evaluated afresh even
// when both report the same resourceVersion. A caller that switches to another
// workload mounts the hook afresh, for example by keying the component.
export function useWorkloadPhases(
  definition: Definition,
  workload: Workload | undefined
): WorkloadPhases {
  const [status, setStatus] = useState<WorkloadPhases & { uid: string; settled: boolean }>(NONE);
  // Read through a ref: the definition is rebuilt every render, so as a
  // dependency it would rerun the effect, and its setStatus, forever.
  const latest = useRef({ definition, workload });
  latest.current = { definition, workload };

  const hasWorkload = !!workload;
  const uid = workload?.metadata?.uid ?? '';
  const resourceVersion = workload?.metadata?.resourceVersion ?? '';
  const definitionVersion = definition.karta.metadata.resourceVersion ?? '';

  useEffect(() => {
    const { definition: currentDefinition, workload: current } = latest.current;
    if (!current) {
      return;
    }
    let cancelled = false;
    evaluatePhases(currentDefinition.karta, current).then(
      phases => !cancelled && setStatus({ uid, phases, settled: true }),
      (evaluationError: unknown) =>
        !cancelled &&
        setStatus({
          uid,
          settled: true,
          phases: [],
          error:
            evaluationError instanceof Error ? evaluationError.message : String(evaluationError),
        })
    );
    return () => {
      cancelled = true;
    };
  }, [uid, resourceVersion, definitionVersion, hasWorkload]);

  return useMemo(
    () =>
      status.settled && status.uid === uid
        ? { phases: status.phases, error: status.error }
        : NO_PHASES,
    [status, uid]
  );
}
