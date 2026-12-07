// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useEffect, useMemo, useRef, useState } from 'react';
import type { Definition } from '../../lib/karta/definitions';
import type { Workload, WorkloadTree } from '../../lib/karta/karta.types';
import { buildTree } from '../../lib/karta/kartaUtil';

export interface WorkloadTreeResult {
  // Null until the first evaluation lands, and when it failed.
  tree: WorkloadTree | null;
  error?: string;
}

const NONE = { uid: '', tree: null as WorkloadTree | null, error: undefined as string | undefined };
const NO_TREE: WorkloadTreeResult = { tree: null };

// The tree of one workload through its definition. The engine is a WASM call,
// so it reruns only for a new version of the workload or of the definition, and
// the result belongs to the object told by its UID, so a re-created workload
// never shows the tree of the one it replaced. The status of the workload is the
// phases of this tree.
export function useWorkloadTree(
  definition: Definition,
  workload: Workload | undefined
): WorkloadTreeResult {
  const [state, setState] = useState(NONE);
  // Read through a ref: the definition is rebuilt every render, so as a
  // dependency it would rerun the effect, and its setState, forever.
  const latest = useRef({ definition, workload });
  latest.current = { definition, workload };

  const hasWorkload = !!workload;
  const uid = workload?.metadata?.uid ?? '';
  const resourceVersion = workload?.metadata?.resourceVersion ?? '';
  // A catalog definition has no resourceVersion, so the origin and name tell
  // which entry won for the kind.
  const definitionVersion = [
    definition.origin,
    definition.karta.metadata.name,
    definition.karta.metadata.resourceVersion ?? '',
  ].join('/');

  useEffect(() => {
    const { definition: currentDefinition, workload: current } = latest.current;
    if (!current) {
      return;
    }
    let cancelled = false;
    buildTree(currentDefinition.karta, current).then(
      tree => !cancelled && setState({ uid, tree, error: undefined }),
      (buildError: unknown) =>
        !cancelled &&
        setState({
          uid,
          tree: null,
          error: buildError instanceof Error ? buildError.message : String(buildError),
        })
    );
    return () => {
      cancelled = true;
    };
  }, [uid, resourceVersion, definitionVersion, hasWorkload]);

  return useMemo(
    () => (state.uid === uid ? { tree: state.tree, error: state.error } : NO_TREE),
    [state, uid]
  );
}
