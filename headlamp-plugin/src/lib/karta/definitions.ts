// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { gvkKey } from './gvkKey';
import type { GroupVersionKind, Karta } from './karta.types';

export type DefinitionOrigin = 'catalog' | 'cluster';

export interface Definition {
  karta: Karta;
  origin: DefinitionOrigin;
  // The workload kind the definition describes. mergeDefinitions only
  // produces definitions that have one, so readers need not re-check the
  // optional chain on karta.spec.
  rootKind: GroupVersionKind;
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

// namedRootKind returns the root kind only when it names a workload. Group is
// empty for core kinds such as Pod, but pkg/catalog requires a version and a
// kind: without them the definition names no workload.
export function namedRootKind(karta: Karta): GroupVersionKind | null {
  // Every step is guarded because the CRD does not require spec: with the
  // validating webhook disabled the API server accepts a Karta without one,
  // and reading through it would throw before the missing-kind check, taking
  // the whole merge down with one incomplete object.
  const kind = karta.spec?.structureDefinition?.rootComponent?.kind;
  if (!kind?.version || !kind.kind) {
    return null;
  }
  return kind;
}

export function rootGVKKey(karta: Karta): string | null {
  const kind = namedRootKind(karta);
  return kind && gvkKey(kind);
}

// The definition each workload type is read through: one per root GVK, a
// cluster definition winning over a catalog one. It selects from listDefinitions
// so the table of definitions and the workloads cannot disagree on which one
// wins. A listing marks every definition claiming one GVK ambiguous, but a
// workload needs a single definition, so the last of them wins here.
// A definition with no root GVK matches no workload, so it is left out rather
// than merged with every other one under a shared key.
export function mergeDefinitions(
  catalogKartas: Karta[],
  clusterKartas: Karta[],
  enableExperimental = false
): Definition[] {
  const byKey = new Map<string, Definition>();

  for (const { karta, origin, rootKind, status } of listDefinitions(
    catalogKartas,
    clusterKartas,
    enableExperimental
  )) {
    // Inactive ones are overridden or name no workload type.
    if (status !== 'inactive' && rootKind !== null) {
      byKey.set(gvkKey(rootKind), { karta, origin, rootKind });
    }
  }

  return Array.from(byKey.values());
}

// Whether the plugin selects a definition for the workload type it covers. It
// describes the lookup, not whether any workload is running.
export type DefinitionStatus = 'active' | 'inactive' | 'ambiguous';

// A listed definition may name no workload type, so its root kind can be null.
export interface ListedDefinition extends Omit<Definition, 'rootKind'> {
  rootKind: GroupVersionKind | null;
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
  clusterKartas: Karta[],
  enableExperimental = false
): ListedDefinition[] {
  const unmapped: ListedDefinition[] = [];
  const claim = (kartas: Karta[], origin: DefinitionOrigin) => {
    const byKey = new Map<string, ListedDefinition[]>();
    for (const karta of kartas) {
      // Filter before merging so an experimental override cannot hide a
      // stable definition when experimental definitions are disabled.
      if (karta.spec?.experimental && !enableExperimental) {
        continue;
      }
      const rootKind = namedRootKind(karta);
      if (rootKind === null) {
        unmapped.push({
          karta,
          origin,
          rootKind,
          status: 'inactive',
          inactiveReason: 'unmapped',
        });
        continue;
      }
      const key = gvkKey(rootKind);
      byKey.set(key, [...(byKey.get(key) ?? []), { karta, origin, rootKind, status: 'active' }]);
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
