// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { K8s } from '@kinvolk/headlamp-plugin/lib';
import type { GroupVersionKind, Karta } from './karta.types';

export type DefinitionOrigin = 'catalog' | 'cluster';

export interface Definition {
  karta: Karta;
  origin: DefinitionOrigin;
}

// KartaCR is the kartas.run.ai CRD, cluster-scoped per
// charts/karta/crds/run.ai_kartas.yaml.
export const KartaCR = K8s.crd.makeCustomResourceClass({
  apiInfo: [{ group: 'run.ai', version: 'v1alpha1' }],
  kind: 'Karta',
  pluralName: 'kartas',
  singularName: 'karta',
  isNamespaced: false,
});

// rootGVKKey mirrors pkg/catalog.RootKey's key shape, so a cluster CR and a
// catalog entry describing the same workload kind collide on the same key.
// Group is empty for core kinds such as Pod, but pkg/catalog requires a version
// and a kind: without them the definition names no workload, so it has no key.
export function rootGVK(karta: Karta): GroupVersionKind | null {
  // Every step is guarded because the CRD does not require spec: with the
  // validating webhook disabled the API server accepts a Karta without one,
  // and reading through it would throw before the missing-kind check, taking
  // the whole merge down with one incomplete object.
  const kind = karta.spec?.structureDefinition?.rootComponent?.kind;
  return kind?.version && kind.kind ? kind : null;
}

export function rootGVKKey(karta: Karta): string | null {
  const kind = rootGVK(karta);
  return kind && `${kind.group}/${kind.version}, Kind=${kind.kind}`;
}

// The definition each workload type is read through: one per root GVK, a
// cluster definition winning over a catalog one. It selects from listDefinitions
// so the table of definitions and the workloads cannot disagree on which one
// wins. A listing marks every definition claiming one GVK ambiguous, but a
// workload needs a single definition, so the last of them wins here.
export function mergeDefinitions(catalogKartas: Karta[], clusterKartas: Karta[]): Definition[] {
  const byKey = new Map<string, Definition>();

  for (const { karta, origin, status } of listDefinitions(catalogKartas, clusterKartas)) {
    const key = rootGVKKey(karta);
    // Inactive ones are overridden or name no workload type.
    if (status !== 'inactive' && key !== null) {
      byKey.set(key, { karta, origin });
    }
  }

  return Array.from(byKey.values());
}

// Whether the plugin selects a definition for the workload type it covers. It
// describes the lookup, not whether any workload is running.
export type DefinitionStatus = 'active' | 'inactive' | 'ambiguous';

export interface ListedDefinition extends Definition {
  status: DefinitionStatus;
  inactiveReason?: 'overridden' | 'unmapped';
}

// Every definition with its status, including the ones the selection hides. A
// cluster definition still wins its root kind, but the catalog definitions it
// overrides are kept and marked inactive, a definition naming no workload type
// is kept and marked inactive, and every definition of the winning origin
// claiming one kind is marked ambiguous instead of the last one silently winning.
export function listDefinitions(
  catalogKartas: Karta[],
  clusterKartas: Karta[]
): ListedDefinition[] {
  const unmapped: ListedDefinition[] = [];
  const claim = (kartas: Karta[], origin: DefinitionOrigin) => {
    const byKey = new Map<string, Definition[]>();
    for (const karta of kartas) {
      const key = rootGVKKey(karta);
      if (key === null) {
        unmapped.push({ karta, origin, status: 'inactive', inactiveReason: 'unmapped' });
        continue;
      }
      byKey.set(key, [...(byKey.get(key) ?? []), { karta, origin }]);
    }
    return byKey;
  };
  const fromCatalog = claim(catalogKartas, 'catalog');
  const fromCluster = claim(clusterKartas, 'cluster');

  const listed: ListedDefinition[] = [];
  for (const key of new Set([...fromCatalog.keys(), ...fromCluster.keys()])) {
    const overriding = fromCluster.get(key);
    const winners = overriding ?? fromCatalog.get(key) ?? [];
    for (const winner of winners) {
      listed.push({ ...winner, status: winners.length > 1 ? 'ambiguous' : 'active' });
    }
    if (overriding) {
      for (const hidden of fromCatalog.get(key) ?? []) {
        listed.push({ ...hidden, status: 'inactive', inactiveReason: 'overridden' });
      }
    }
  }
  return [...listed, ...unmapped];
}
