// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useKartaDefinitions, useServedKinds, kindFetcherProps, getAllowedNamespaces } = vi.hoisted(
  () => ({
    useKartaDefinitions: vi.fn(),
    useServedKinds: vi.fn(),
    kindFetcherProps: [] as any[],
    getAllowedNamespaces: vi.fn(() => [] as string[]),
  })
);

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { cluster: { getAllowedNamespaces } },
}));
vi.mock('../../useKartaDefinitions/useKartaDefinitions', () => ({ useKartaDefinitions }));
vi.mock('../../useServedKinds/useServedKinds', () => ({
  useServedKinds,
  groupVersionOf: (group: string, version: string) => (group ? `${group}/${version}` : version),
  servedKindKey: (group: string, version: string, kind: string) =>
    `${group ? `${group}/${version}` : version}/${kind}`,
}));
vi.mock('../KindFetcher/KindFetcher', () => ({
  KindFetcher: (props: any) => {
    kindFetcherProps.push(props);
    return null;
  },
}));

import type { Definition } from '../../../k8s/definitions';
import type { ServedKind } from '../../useServedKinds/useServedKinds';
import { ClusterFetcher, ClusterState } from './ClusterFetcher';

function definition(name: string, group: string, version: string, kind = name): Definition {
  return {
    karta: {
      apiVersion: 'run.ai/v1alpha1',
      kind: 'Karta',
      metadata: { name },
      spec: { structureDefinition: { rootComponent: { kind: { group, version, kind } } } },
    },
    origin: 'catalog',
    rootKind: { group, version, kind },
  };
}

function givenDefinitions(definitions: Definition[], error: Error | null = null) {
  useKartaDefinitions.mockReturnValue({
    definitions,
    loading: false,
    error,
    installed: true,
    crdMissing: false,
  });
}

function givenDiscovery(
  served: Map<string, ServedKind> | null,
  extra: { failedGroupVersions?: Set<string>; error?: Error | null } = {}
) {
  useServedKinds.mockReturnValue({
    served,
    failedGroupVersions: extra.failedGroupVersions ?? new Set<string>(),
    loading: false,
    error: extra.error ?? null,
  });
}

const deploymentServed = new Map([
  ['apps/v1/Deployment', { plural: 'deployments', namespaced: true }],
]);

function renderCluster(cluster = 'cluster-a', namespaces?: string[]) {
  const states: ClusterState[] = [];
  render(
    <ClusterFetcher
      cluster={cluster}
      namespaces={namespaces}
      onRows={vi.fn()}
      onError={vi.fn()}
      onState={(_c, state) => states.push(state)}
    />
  );
  return states;
}

beforeEach(() => {
  kindFetcherProps.length = 0;
  useKartaDefinitions.mockReset();
  useServedKinds.mockReset();
  getAllowedNamespaces.mockReset();
  getAllowedNamespaces.mockReturnValue([]);
});

describe('ClusterFetcher', () => {
  it('mounts a fetcher only for the kinds the cluster serves', async () => {
    givenDefinitions([
      definition('Deployment', 'apps', 'v1'),
      definition('MPIJob', 'kubeflow.org', 'v1'),
    ]);
    givenDiscovery(deploymentServed);

    renderCluster();

    await waitFor(() => expect(kindFetcherProps).toHaveLength(1));
    expect(kindFetcherProps[0].plural).toBe('deployments');
    // Its own cluster, so another cluster's workloads are not read through
    // this cluster's definitions.
    expect(kindFetcherProps[0].cluster).toBe('cluster-a');
  });

  it('hands the chosen namespaces to each kind it fetches', async () => {
    givenDefinitions([definition('Deployment', 'apps', 'v1')]);
    givenDiscovery(deploymentServed);

    renderCluster('cluster-a', ['default']);

    await waitFor(() => expect(kindFetcherProps).toHaveLength(1));
    expect(kindFetcherProps[0].namespaces).toEqual(['default']);
  });

  // useList turns an empty namespace list into a request with no namespace,
  // which lists the whole cluster. Selecting one this cluster disallows must
  // not widen the read.
  it('fetches nothing when the selection and the allowed namespaces do not overlap', async () => {
    getAllowedNamespaces.mockReturnValue(['team-b']);
    givenDefinitions([definition('Deployment', 'apps', 'v1')]);
    givenDiscovery(deploymentServed);

    const states = renderCluster('cluster-a', ['team-a']);

    await waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(kindFetcherProps).toHaveLength(0);
    expect(states.slice(-1)[0]?.expectedKinds).toEqual([]);
  });

  // useList drops the namespaces for a cluster-scoped kind, so the selection
  // cannot affect it and it must still be listed.
  it('keeps cluster-scoped kinds when the selection is disallowed', async () => {
    getAllowedNamespaces.mockReturnValue(['team-b']);
    givenDefinitions([
      definition('Deployment', 'apps', 'v1'),
      definition('StorageClass', 'storage.k8s.io', 'v1'),
    ]);
    givenDiscovery(
      new Map([
        ['apps/v1/Deployment', { plural: 'deployments', namespaced: true }],
        ['storage.k8s.io/v1/StorageClass', { plural: 'storageclasses', namespaced: false }],
      ])
    );

    const states = renderCluster('cluster-a', ['team-a']);

    await waitFor(() => expect(kindFetcherProps).toHaveLength(1));
    expect(kindFetcherProps[0].definition.karta.metadata.name).toBe('StorageClass');
    expect(states.slice(-1)[0]?.expectedKinds).toEqual(['storage.k8s.io/v1, Kind=StorageClass']);
  });

  // An empty table with no explanation reads as "no workloads".
  it('says why when the selection hides every namespaced kind', async () => {
    getAllowedNamespaces.mockReturnValue(['team-b']);
    givenDefinitions([definition('Deployment', 'apps', 'v1')]);
    givenDiscovery(deploymentServed);

    const states = renderCluster('cluster-a', ['team-a']);

    await waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(states.slice(-1)[0]?.warning?.message).toBe(
      'the selected namespaces are not allowed on this cluster'
    );
    // Not fatal: the cluster is readable, it just has nothing to show here.
    expect(states.slice(-1)[0]?.error).toBeNull();
  });

  it('narrows the selection to the namespaces the cluster allows', async () => {
    getAllowedNamespaces.mockReturnValue(['team-a', 'team-b']);
    givenDefinitions([definition('Deployment', 'apps', 'v1')]);
    givenDiscovery(deploymentServed);

    renderCluster('cluster-a', ['team-a', 'team-z']);

    await waitFor(() => expect(kindFetcherProps).toHaveLength(1));
    expect(kindFetcherProps[0].namespaces).toEqual(['team-a']);
  });

  it('passes its own cluster to the definitions and discovery hooks', () => {
    givenDefinitions([]);
    givenDiscovery(new Map());

    renderCluster('cluster-b');

    expect(useKartaDefinitions).toHaveBeenCalledWith('cluster-b', undefined);
    expect(useServedKinds).toHaveBeenCalledWith('cluster-b', expect.any(Array));
  });

  it('reports the kinds it expects to report, so a caller knows what to wait for', async () => {
    givenDefinitions([definition('Deployment', 'apps', 'v1')]);
    givenDiscovery(deploymentServed);

    const states = renderCluster();

    await waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(states.slice(-1)[0]?.expectedKinds).toEqual(['apps/v1, Kind=Deployment']);
    expect(states.slice(-1)[0]?.loading).toBe(false);
  });

  // A cluster Karta can reuse the name the catalog gives another kind, and
  // mergeDefinitions keeps both because their kinds differ. Keyed by name, the
  // two would write to one entry and one would replace the other.
  it('keeps two definitions that share a name but describe different kinds apart', async () => {
    givenDefinitions([
      definition('apps-deployment-v1', 'apps', 'v1', 'Deployment'),
      definition('apps-deployment-v1', 'batch', 'v1', 'Job'),
    ]);
    givenDiscovery(
      new Map([
        ['apps/v1/Deployment', { plural: 'deployments', namespaced: true }],
        ['batch/v1/Job', { plural: 'jobs', namespaced: true }],
      ])
    );

    const states = renderCluster();

    await waitFor(() =>
      expect(states.slice(-1)[0]?.expectedKinds).toEqual([
        'apps/v1, Kind=Deployment',
        'batch/v1, Kind=Job',
      ])
    );
    expect(new Set(kindFetcherProps.map(props => props.definition.rootKind.kind))).toEqual(
      new Set(['Deployment', 'Job'])
    );
  });

  function notReadyCluster(reason: string) {
    const cluster = definition('RayJob', 'ray.io', 'v1');
    cluster.origin = 'cluster';
    cluster.karta.status = {
      conditions: [{ type: 'Ready', status: 'False', reason }],
    } as any;
    return cluster;
  }

  const notReady = (reason?: string) =>
    ({ conditions: [{ type: 'Ready', status: 'False', ...(reason ? { reason } : {}) }] } as any);

  it('reports the not-ready reason of a cluster definition', async () => {
    givenDefinitions([notReadyCluster('InvalidSpec')]);
    givenDiscovery(deploymentServed);

    const states = renderCluster();

    await waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(states.slice(-1)[0]?.notReadyByKind).toEqual({
      'ray.io/v1, Kind=RayJob': 'InvalidSpec',
    });
  });

  // A built-in definition has no cluster resource for an operator to report on.
  it('does not flag a catalog definition even when it carries a False Ready condition', async () => {
    const catalog = definition('Deployment', 'apps', 'v1');
    catalog.karta.status = notReady('X');
    givenDefinitions([catalog]);
    givenDiscovery(deploymentServed);

    const states = renderCluster();

    await waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(states.slice(-1)[0]?.notReadyByKind).toEqual({});
  });

  it('reports an empty reason when the operator gave none', async () => {
    const cluster = definition('RayJob', 'ray.io', 'v1');
    cluster.origin = 'cluster';
    cluster.karta.status = notReady();
    givenDefinitions([cluster]);
    givenDiscovery(deploymentServed);

    const states = renderCluster();

    await waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(states.slice(-1)[0]?.notReadyByKind).toEqual({ 'ray.io/v1, Kind=RayJob': '' });
  });

  it('reports a ready cluster definition as not flagged', async () => {
    const cluster = definition('RayJob', 'ray.io', 'v1');
    cluster.origin = 'cluster';
    cluster.karta.status = { conditions: [{ type: 'Ready', status: 'True' }] } as any;
    givenDefinitions([cluster]);
    givenDiscovery(deploymentServed);

    const states = renderCluster();

    await waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(states.slice(-1)[0]?.notReadyByKind).toEqual({});
  });

  // The callback is stable across both renders, as useWorkloadRows passes it,
  // so only the changed verdict can trigger the second report.
  it('reports again when a definition turns not Ready', async () => {
    const ready = definition('RayJob', 'ray.io', 'v1');
    ready.origin = 'cluster';
    ready.karta.status = { conditions: [{ type: 'Ready', status: 'True' }] } as any;
    givenDefinitions([ready]);
    givenDiscovery(deploymentServed);
    const states: ClusterState[] = [];
    const onState = (_cluster: string, state: ClusterState) => states.push(state);
    const element = () => (
      <ClusterFetcher cluster="cluster-a" onRows={vi.fn()} onError={vi.fn()} onState={onState} />
    );
    const { rerender } = render(element());
    await waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(states.slice(-1)[0]?.notReadyByKind).toEqual({});

    givenDefinitions([notReadyCluster('InvalidSpec')]);
    rerender(element());

    await waitFor(() =>
      expect(states.slice(-1)[0]?.notReadyByKind).toEqual({
        'ray.io/v1, Kind=RayJob': 'InvalidSpec',
      })
    );
  });

  it('reports a kind whose group never answered rather than omitting it', async () => {
    givenDefinitions([definition('RayJob', 'ray.io', 'v1')]);
    givenDiscovery(new Map(), { failedGroupVersions: new Set(['ray.io/v1']) });

    const states = renderCluster();

    await waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(states.slice(-1)[0]?.discoveryFailures['ray.io/v1, Kind=RayJob']?.message).toBe(
      'discovery failed for ray.io/v1'
    );
    expect(kindFetcherProps).toHaveLength(0);
  });

  it('does not report a served kind of a group whose later refresh failed', async () => {
    givenDefinitions([
      definition('Deployment', 'apps', 'v1'),
      definition('RayJob', 'ray.io', 'v1'),
    ]);
    givenDiscovery(deploymentServed, {
      failedGroupVersions: new Set(['apps/v1', 'ray.io/v1']),
    });

    const states = renderCluster();

    await waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(Object.keys(states.slice(-1)[0]?.discoveryFailures ?? {})).toEqual([
      'ray.io/v1, Kind=RayJob',
    ]);
  });

  // Listing catalog kinds needs no permission on kartas.run.ai, so a user who
  // cannot read the CRs still gets a full table.
  it('treats a CR list failure as partial while the catalog still describes kinds', async () => {
    givenDefinitions([definition('Deployment', 'apps', 'v1')], new Error('kartas forbidden'));
    givenDiscovery(deploymentServed);

    const states = renderCluster();

    await waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(states.slice(-1)[0]?.error).toBeNull();
    expect(states.slice(-1)[0]?.warning?.message).toBe('kartas forbidden');
    expect(states.slice(-1)[0]?.expectedKinds).toEqual(['apps/v1, Kind=Deployment']);
  });

  it('treats a definitions failure as fatal when nothing is left to describe', async () => {
    givenDefinitions([], new Error('kartas forbidden'));
    givenDiscovery(new Map());

    const states = renderCluster();

    await waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(states.slice(-1)[0]?.error?.message).toBe('kartas forbidden');
  });

  it('reports a discovery failure as this cluster failing', async () => {
    givenDefinitions([definition('Deployment', 'apps', 'v1')]);
    givenDiscovery(null, { error: new Error('discovery unreachable') });

    const states = renderCluster();

    await waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(states.slice(-1)[0]?.error?.message).toBe('discovery unreachable');
    expect(states.slice(-1)[0]?.expectedKinds).toEqual([]);
  });
});
