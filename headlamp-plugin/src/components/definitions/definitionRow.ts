// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import {
  type DefinitionOrigin,
  type DefinitionStatus,
  type ListedDefinition,
  namedRootKind,
} from '../../lib/karta/definitions';
import type { GroupVersionKind } from '../../lib/karta/karta.types';
import { type ReadyCondition, readyCondition } from '../../lib/karta/readyCondition';

// Not a column: the Instances column reads it. Until the cluster's own
// definitions have arrived it is not final, because a catalog definition only
// looks active while nothing can override it yet.
export type DefinitionRowStatus = DefinitionStatus | 'pending';

export interface DefinitionRow {
  id: string;
  cluster: string;
  name: string;
  origin: DefinitionOrigin;
  // Null for a definition that names no workload type.
  kind: GroupVersionKind | null;
  components: string[];
  status: DefinitionRowStatus;
  inactiveReason?: 'overridden' | 'unmapped';
  // Catalog definitions are not CRs, so no operator reports on them: they are
  // not applicable, whether or not an operator is installed or the cluster answers.
  ready: ReadyCondition;
  creationTimestamp: string;
  // Everything the Instances cell shows depends on. The table re-renders a cell
  // only when its column value changes, so a field the cell reads belongs here.
  instancesKey: string;
}

export function buildDefinitionRow(
  { karta, origin, status, inactiveReason }: ListedDefinition,
  cluster: string,
  statusPending = false
): DefinitionRow {
  const structure = karta.spec?.structureDefinition;
  const kind = namedRootKind(karta);
  const settledStatus = statusPending ? 'pending' : status;
  const settledReason = statusPending ? undefined : inactiveReason;
  return {
    id: `${cluster}/${origin}/${karta.metadata.name}`,
    cluster,
    name: karta.metadata.name,
    origin,
    kind,
    components: [
      structure?.rootComponent?.name,
      ...(structure?.childComponents ?? []).map(c => c.name),
    ].filter((name): name is string => !!name),
    status: settledStatus,
    inactiveReason: settledReason,
    ready: origin === 'cluster' ? readyCondition(karta) : { state: 'not-applicable' },
    creationTimestamp: karta.metadata.creationTimestamp ?? '',
    instancesKey: [
      cluster,
      kind?.group,
      kind?.version,
      kind?.kind,
      settledStatus,
      settledReason,
    ].join('/'),
  };
}
