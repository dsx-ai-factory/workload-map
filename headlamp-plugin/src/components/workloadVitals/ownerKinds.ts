// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { gvkKey } from '../../k8s/gvkKey';
import type { GroupVersionKind, OwnerReference } from '../../lib/karta/karta.types';

export interface OwnedObject {
  metadata: { uid?: string; ownerReferences?: OwnerReference[] };
}

// The kinds that still have to be read to climb every controller chain to the
// workload: a controller whose object is not known yet, named by a pod or by
// an owner read in an earlier round. The workload itself ends a chain, and a
// pod is already in the pod list, so neither is fetched. A reference without
// an apiVersion or kind cannot be read at all and is left out; the chain it
// names simply ends, as it does for a controller that is gone.
export function ownerKindsNeeded(
  objects: readonly OwnedObject[],
  knownUids: ReadonlySet<string>,
  workloadUid: string | undefined
): GroupVersionKind[] {
  const needed = new Map<string, GroupVersionKind>();
  for (const object of objects) {
    for (const reference of object.metadata.ownerReferences ?? []) {
      if (
        reference.controller !== true ||
        !reference.apiVersion ||
        !reference.kind ||
        reference.kind === 'Pod' ||
        (reference.uid !== undefined &&
          (reference.uid === workloadUid || knownUids.has(reference.uid)))
      ) {
        continue;
      }
      const separator = reference.apiVersion.lastIndexOf('/');
      const kind: GroupVersionKind =
        separator === -1
          ? { group: '', version: reference.apiVersion, kind: reference.kind }
          : {
              group: reference.apiVersion.slice(0, separator),
              version: reference.apiVersion.slice(separator + 1),
              kind: reference.kind,
            };
      needed.set(gvkKey(kind), kind);
    }
  }
  return [...needed.values()];
}
