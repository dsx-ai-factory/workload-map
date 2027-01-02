// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkloadPods } from './WorkloadPods';

const state = vi.hoisted(() => ({
  pods: [] as unknown[],
  ownerResult: [null, null] as [unknown, unknown],
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: {
    ResourceClasses: {
      Pod: { useList: () => [state.pods, null] },
    },
  },
}));

vi.mock('../../hooks/useServedKinds/useServedKinds', () => ({
  useServedKinds: () => ({
    served: new Map([['apps/v1/ReplicaSet', { plural: 'replicasets', namespaced: true }]]),
    failedGroupVersions: new Set(),
    groupVersionErrors: new Map(),
    answeredGroupVersions: new Set(['apps/v1']),
    loading: false,
    error: null,
  }),
  kindDiscovery: (
    discovery: { served: Map<string, unknown> } | undefined,
    kind: { group: string; version: string; kind: string }
  ) => {
    const served = discovery?.served.get(`${kind.group}/${kind.version}/${kind.kind}`);
    return served ? { phase: 'served', served } : { phase: 'missing' };
  },
}));

vi.mock('../../k8s/workloads', () => ({
  makeWorkloadClass: () => ({ useList: () => state.ownerResult }),
}));

vi.mock('../../lib/karta/kartaUtil', () => ({
  attributePods: async (
    _definition: unknown,
    _tree: unknown,
    _pods: unknown,
    _workload: unknown,
    owners: unknown[]
  ) => ({
    Pods: [],
    Unattributed: [],
    Components: [{ Name: 'web', Ready: owners.length, Total: 1 }],
    Warnings: [],
  }),
}));

const pod = {
  jsonData: {
    metadata: {
      name: 'web-abc-1',
      uid: 'pod-1',
      resourceVersion: '1',
      ownerReferences: [
        {
          apiVersion: 'apps/v1',
          kind: 'ReplicaSet',
          name: 'web-abc',
          uid: 'rs-1',
          controller: true,
        },
      ],
    },
  },
};

const replicaSet = {
  jsonData: {
    metadata: { name: 'web-abc', uid: 'rs-1', resourceVersion: '1' },
  },
};

function element() {
  return (
    <WorkloadPods
      cluster="cluster"
      namespace="default"
      definition={
        {
          origin: 'builtin',
          karta: { metadata: { name: 'deployment' } },
          rootKind: { group: 'apps', version: 'v1', kind: 'Deployment' },
        } as never
      }
      workload={
        {
          kind: 'Deployment',
          metadata: { name: 'web', uid: 'wl-1', resourceVersion: '1' },
        } as never
      }
      tree={{ Children: [{ Name: 'web' }] } as never}
      phases={['Running']}
    />
  );
}

afterEach(() => {
  cleanup();
});

describe('WorkloadPods', () => {
  beforeEach(() => {
    state.pods = [pod];
    state.ownerResult = [null, null];
  });

  it('discovers owners, shows the attributed count and updates when the owner list changes', async () => {
    state.ownerResult = [[], null];
    const { rerender } = render(element());

    expect(await screen.findByText('0/1')).toBeTruthy();

    state.ownerResult = [[replicaSet], null];
    rerender(element());

    expect(await screen.findByText('1/1')).toBeTruthy();
  });

  it('drops the low-count warning when a failed owner read recovers with an empty list', async () => {
    state.ownerResult = [null, new Error('replicasets is forbidden')];
    const { rerender } = render(element());

    expect(await screen.findByText(/counts may be low/)).toBeTruthy();

    state.ownerResult = [[], null];
    rerender(element());

    expect(await screen.findByText('ready/total from pod attribution')).toBeTruthy();
    expect(screen.queryByText(/counts may be low/)).toBeNull();
  });
});
