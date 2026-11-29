// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it, vi } from 'vitest';

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { crd: { makeCustomResourceClass: vi.fn(() => ({ useList: vi.fn() })) } },
}));

import { listDefinitions, mergeDefinitions, namedRootKind, rootGVKKey } from './definitions';
import type { Karta } from './karta.types';

function karta(
  name: string,
  kind?: { group: string; version: string; kind: string },
  experimental?: boolean
): Karta {
  return {
    apiVersion: 'run.ai/v1alpha1',
    kind: 'Karta',
    metadata: { name },
    spec: { experimental, structureDefinition: { rootComponent: { kind } } },
  };
}

const deploymentGVK = { group: 'apps', version: 'v1', kind: 'Deployment' };
const jobGVK = { group: 'batch', version: 'v1', kind: 'Job' };

describe('namedRootKind', () => {
  it('returns the root kind of a definition that names one', () => {
    expect(namedRootKind(karta('deployment', deploymentGVK))).toEqual(deploymentGVK);
  });

  it('returns null without a root kind, version or spec', () => {
    expect(namedRootKind(karta('no-kind'))).toBeNull();
    expect(namedRootKind({ metadata: { name: 'specless' } } as Karta)).toBeNull();
    expect(namedRootKind(karta('no-version', { ...deploymentGVK, version: '' }))).toBeNull();
  });
});

describe('rootGVKKey', () => {
  it('formats the key from the root component kind', () => {
    expect(rootGVKKey(karta('deployment', deploymentGVK))).toBe('apps/v1, Kind=Deployment');
  });

  it('has no key when the root component has no kind', () => {
    expect(rootGVKKey(karta('no-kind'))).toBeNull();
  });

  // The CRD does not require spec, so a Karta applied while the validating
  // webhook is down reaches the plugin without one.
  it('has no key, rather than throwing, when the Karta has no spec at all', () => {
    const specless = {
      apiVersion: 'run.ai/v1alpha1',
      kind: 'Karta',
      metadata: { name: 'specless' },
    };

    expect(rootGVKKey(specless as Karta)).toBeNull();
  });

  it('has no key when the root kind is missing a version', () => {
    expect(
      rootGVKKey(karta('no-version', { group: 'apps', version: '', kind: 'Deployment' }))
    ).toBeNull();
  });

  it('keys a core kind, whose group is empty', () => {
    expect(rootGVKKey(karta('pod', { group: '', version: 'v1', kind: 'Pod' }))).toBe(
      '/v1, Kind=Pod'
    );
  });
});

describe('mergeDefinitions', () => {
  it('excludes experimental definitions from both sources by default', () => {
    const catalogDeployment = karta('catalog-deployment', deploymentGVK, true);
    const clusterJob = karta('cluster-job', jobGVK, true);

    expect(mergeDefinitions([catalogDeployment], [clusterJob])).toEqual([]);
  });

  it('includes experimental definitions from both sources when enabled', () => {
    const catalogDeployment = karta('catalog-deployment', deploymentGVK, true);
    const clusterJob = karta('cluster-job', jobGVK, true);

    expect(mergeDefinitions([catalogDeployment], [clusterJob], true)).toEqual([
      { karta: catalogDeployment, origin: 'catalog', rootKind: deploymentGVK },
      { karta: clusterJob, origin: 'cluster', rootKind: jobGVK },
    ]);
  });

  it('keeps a stable catalog definition when its cluster override is experimental', () => {
    const catalogDeployment = karta('catalog-deployment', deploymentGVK, false);
    const clusterDeployment = karta('cluster-deployment', deploymentGVK, true);

    expect(mergeDefinitions([catalogDeployment], [clusterDeployment])).toEqual([
      { karta: catalogDeployment, origin: 'catalog', rootKind: deploymentGVK },
    ]);
    expect(mergeDefinitions([catalogDeployment], [clusterDeployment], true)).toEqual([
      { karta: clusterDeployment, origin: 'cluster', rootKind: deploymentGVK },
    ]);
  });

  it('returns catalog-only entries when there are no cluster kartas', () => {
    const catalog = [karta('catalog-deployment', deploymentGVK)];

    const merged = mergeDefinitions(catalog, []);

    expect(merged).toEqual([{ karta: catalog[0], origin: 'catalog', rootKind: deploymentGVK }]);
  });

  it('lets a cluster karta override a catalog entry for the same GVK', () => {
    const catalogDeployment = karta('catalog-deployment', deploymentGVK);
    const clusterDeployment = karta('cluster-deployment', deploymentGVK);

    const merged = mergeDefinitions([catalogDeployment], [clusterDeployment]);

    expect(merged).toEqual([
      { karta: clusterDeployment, origin: 'cluster', rootKind: deploymentGVK },
    ]);
  });

  it('skips a spec-less Karta instead of failing the whole merge', () => {
    const specless = {
      apiVersion: 'run.ai/v1alpha1',
      kind: 'Karta',
      metadata: { name: 'specless' },
    };
    const clusterDeployment = karta('cluster-deployment', deploymentGVK);

    const merged = mergeDefinitions([], [specless as Karta, clusterDeployment]);

    // One incomplete object must not take the valid definitions down with it.
    expect(merged).toEqual([
      { karta: clusterDeployment, origin: 'cluster', rootKind: deploymentGVK },
    ]);
  });

  it('leaves out definitions with no root GVK rather than letting them collide', () => {
    const firstRootless = karta('rootless-one');
    const secondRootless = karta('rootless-two');
    const clusterDeployment = karta('cluster-deployment', deploymentGVK);

    const merged = mergeDefinitions([firstRootless, secondRootless], [clusterDeployment]);

    expect(merged).toEqual([
      { karta: clusterDeployment, origin: 'cluster', rootKind: deploymentGVK },
    ]);
  });

  it('keeps the last of two definitions claiming one kind', () => {
    const merged = mergeDefinitions(
      [karta('catalog-a', jobGVK), karta('catalog-b', jobGVK)],
      [karta('cluster-a', deploymentGVK), karta('cluster-b', deploymentGVK)]
    );
    expect(merged.map(d => [d.karta.metadata.name, d.origin])).toEqual([
      ['catalog-b', 'catalog'],
      ['cluster-b', 'cluster'],
    ]);
  });

  it('keeps non-colliding catalog and cluster entries side by side', () => {
    const catalogJob = karta('catalog-job', jobGVK);
    const clusterDeployment = karta('cluster-deployment', deploymentGVK);

    const merged = mergeDefinitions([catalogJob], [clusterDeployment]);

    expect(merged).toEqual(
      expect.arrayContaining([
        { karta: catalogJob, origin: 'catalog', rootKind: jobGVK },
        { karta: clusterDeployment, origin: 'cluster', rootKind: deploymentGVK },
      ])
    );
    expect(merged).toHaveLength(2);
  });
});

describe('listDefinitions', () => {
  const summary = (kartas: ReturnType<typeof listDefinitions>) =>
    kartas.map(d => [d.karta.metadata.name, d.origin, d.status, d.inactiveReason]);

  it('keeps the catalog definition a cluster one overrides, as inactive', () => {
    const listed = listDefinitions(
      [karta('apps-deployment-v1', deploymentGVK)],
      [karta('custom-deployment', deploymentGVK)]
    );
    expect(summary(listed)).toEqual([
      ['custom-deployment', 'cluster', 'active', undefined],
      ['apps-deployment-v1', 'catalog', 'inactive', 'overridden'],
    ]);
  });

  it('marks every claimant of one kind from the winning origin ambiguous', () => {
    const listed = listDefinitions([], [karta('a', jobGVK), karta('b', jobGVK)]);
    expect(summary(listed)).toEqual([
      ['a', 'cluster', 'ambiguous', undefined],
      ['b', 'cluster', 'ambiguous', undefined],
    ]);
  });

  it('keeps a definition naming no workload type, inactive and last', () => {
    const listed = listDefinitions([karta('no-kind')], [karta('job', jobGVK)]);
    expect(summary(listed)).toEqual([
      ['job', 'cluster', 'active', undefined],
      ['no-kind', 'catalog', 'inactive', 'unmapped'],
    ]);
  });

  it('selects the same definitions mergeDefinitions does', () => {
    const catalogKartas = [karta('apps-deployment-v1', deploymentGVK), karta('job', jobGVK)];
    const clusterKartas = [karta('custom-deployment', deploymentGVK)];
    const active = listDefinitions(catalogKartas, clusterKartas)
      .filter(d => d.status === 'active')
      .map(d => d.karta.metadata.name)
      .sort();
    const merged = mergeDefinitions(catalogKartas, clusterKartas)
      .map(d => d.karta.metadata.name)
      .sort();
    expect(active).toEqual(merged);
  });

  // The listing marks both ambiguous and a workload needs one of them: the
  // two must still pick it from the same claimants.
  it('offers mergeDefinitions the claimants of a kind it then picks one of', () => {
    const catalogKartas = [karta('catalog-job', jobGVK), karta('no-kind')];
    const clusterKartas = [karta('a', deploymentGVK), karta('b', deploymentGVK)];
    const listed = listDefinitions(catalogKartas, clusterKartas);
    const merged = mergeDefinitions(catalogKartas, clusterKartas);

    const candidates = listed.filter(d => d.status !== 'inactive').map(d => d.karta.metadata.name);
    expect(candidates).toEqual(['catalog-job', 'a', 'b']);
    expect(merged.map(d => d.karta.metadata.name)).toEqual(['catalog-job', 'b']);
  });
});
