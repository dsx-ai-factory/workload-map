// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useEffect, useRef, useState } from 'react';
import type { Definition } from '../../lib/karta/definitions';
import type { Workload } from '../../lib/karta/karta.types';
import { evaluatePhases } from '../../lib/karta/kartaUtil';

export interface WorkloadPhases {
  phases: string[];
  // Set when the status could not be evaluated, in which case phases is empty
  // rather than holding the last known result.
  error?: string;
}

// The status of one workload through its definition. The engine is a WASM
// call, so it reruns only for a new version of the workload or of the
// definition. State belongs to one workload: a caller that switches to another
// mounts the hook afresh, for example by keying the component.
export function useWorkloadPhases(
  definition: Definition,
  workload: Workload | undefined
): WorkloadPhases {
  const [status, setStatus] = useState<WorkloadPhases>({ phases: [] });
  // Read through a ref: the definition is rebuilt every render, so as a
  // dependency it would rerun the effect, and its setStatus, forever.
  const latest = useRef({ definition, workload });
  latest.current = { definition, workload };

  const hasWorkload = !!workload;
  const resourceVersion = workload?.metadata?.resourceVersion ?? '';
  const definitionVersion = definition.karta.metadata.resourceVersion ?? '';

  useEffect(() => {
    const { definition: currentDefinition, workload: current } = latest.current;
    if (!current) {
      return;
    }
    let cancelled = false;
    evaluatePhases(currentDefinition.karta, current).then(
      phases => !cancelled && setStatus({ phases }),
      (evaluationError: unknown) =>
        !cancelled &&
        setStatus({
          phases: [],
          error:
            evaluationError instanceof Error ? evaluationError.message : String(evaluationError),
        })
    );
    return () => {
      cancelled = true;
    };
  }, [resourceVersion, definitionVersion, hasWorkload]);

  return status;
}
