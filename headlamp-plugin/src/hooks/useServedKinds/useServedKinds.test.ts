// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({ ApiProxy: { request } }));

import { groupVersionOf, kindDiscovery, servedKindKey, useServedKinds } from './useServedKinds';

const apps = { group: 'apps', version: 'v1', kind: 'Deployment' };
const pod = { group: '', version: 'v1', kind: 'Pod' };
const mpiV1 = { group: 'kubeflow.org', version: 'v1', kind: 'MPIJob' };
const rayJob = { group: 'ray.io', version: 'v1', kind: 'RayJob' };

// kubeflow.org/v1 is served and holds PyTorchJob, but MPIJob lives in
// v2beta1 — the case a group-level check gets wrong.
function mockDiscovery() {
  request.mockImplementation((path: string) => {
    switch (path) {
      case '/apis':
        return Promise.resolve({
          groups: [
            { versions: [{ groupVersion: 'apps/v1' }] },
            { versions: [{ groupVersion: 'kubeflow.org/v1' }] },
          ],
        });
      case '/apis/apps/v1':
        return Promise.resolve({
          resources: [
            { name: 'deployments', kind: 'Deployment', namespaced: true },
            { name: 'deployments/status', kind: 'Deployment', namespaced: true },
          ],
        });
      case '/apis/kubeflow.org/v1':
        return Promise.resolve({
          resources: [{ name: 'pytorchjobs', kind: 'PyTorchJob', namespaced: true }],
        });
      case '/api/v1':
        return Promise.resolve({
          resources: [
            { name: 'pods', kind: 'Pod', namespaced: true },
            { name: 'namespaces', kind: 'Namespace', namespaced: false },
          ],
        });
      default:
        return Promise.reject(new Error(`unexpected request: ${path}`));
    }
  });
}

describe('useServedKinds', () => {
  beforeEach(() => {
    request.mockReset();
  });

  it('reports a kind whose group is served but whose resource is not', async () => {
    mockDiscovery();

    const { result } = renderHook(() => useServedKinds('cluster-a', [apps, mpiV1]));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.served?.get(servedKindKey('apps', 'v1', 'Deployment'))).toEqual({
      plural: 'deployments',
      namespaced: true,
    });
    // The group is served, the kind is not.
    expect(result.current.served?.has(servedKindKey('kubeflow.org', 'v1', 'MPIJob'))).toBe(false);
  });

  it('never asks for the resource list of a group the cluster does not serve', async () => {
    mockDiscovery();

    const { result } = renderHook(() => useServedKinds('cluster-a', [apps, rayJob]));

    await waitFor(() => expect(result.current.loading).toBe(false));
    // Compare paths only. Matching the whole call would never fail, since the
    // second argument is always { cluster } and never the {} being asserted.
    const paths = request.mock.calls.map(call => call[0]);
    expect(paths).not.toContain('/apis/ray.io/v1');
    expect(result.current.served?.has(servedKindKey('ray.io', 'v1', 'RayJob'))).toBe(false);
  });

  it('settles a group the cluster does not serve before a slow group answers', async () => {
    request.mockImplementation((path: string) =>
      path === '/apis'
        ? Promise.resolve({ groups: [{ versions: [{ groupVersion: 'apps/v1' }] }] })
        : new Promise(() => {})
    );

    const { result } = renderHook(() => useServedKinds('cluster-a', [apps, rayJob]));

    await waitFor(() => expect(result.current.answeredGroupVersions.has('ray.io/v1')).toBe(true));
    expect(result.current.loading).toBe(true);
    expect(kindDiscovery(result.current, rayJob)).toEqual({ phase: 'missing' });
    expect(kindDiscovery(result.current, apps)).toEqual({ phase: 'loading' });
  });

  it('asks a failed group again on the next wave and drops it from the failed set once it answers', async () => {
    let rayCalls = 0;
    request.mockImplementation((path: string) => {
      switch (path) {
        case '/apis':
          return Promise.resolve({
            groups: [
              { versions: [{ groupVersion: 'apps/v1' }] },
              { versions: [{ groupVersion: 'ray.io/v1' }] },
            ],
          });
        case '/apis/apps/v1':
          return Promise.resolve({ resources: [] });
        case '/apis/ray.io/v1':
          rayCalls++;
          return rayCalls === 1
            ? Promise.reject(new Error('503'))
            : Promise.resolve({
                resources: [{ name: 'rayjobs', kind: 'RayJob', namespaced: true }],
              });
        default:
          return Promise.resolve({ resources: [] });
      }
    });

    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: { kinds: [apps, rayJob] },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.failedGroupVersions).toEqual(new Set(['ray.io/v1']));
    // A failure is not an answer: it must not count as one.
    expect(result.current.answeredGroupVersions.has('ray.io/v1')).toBe(false);

    rerender({ kinds: [apps, rayJob, pod] });
    await waitFor(() => expect(result.current.failedGroupVersions.size).toBe(0));
    expect(rayCalls).toBe(2);
    expect(result.current.answeredGroupVersions.has('ray.io/v1')).toBe(true);
    expect(result.current.served?.has(servedKindKey('ray.io', 'v1', 'RayJob'))).toBe(true);
  });

  it('publishes an answer to a request an earlier wave started, once that wave is cancelled', async () => {
    let answerApps: (value: unknown) => void = () => {};
    request.mockImplementation((path: string) => {
      switch (path) {
        case '/apis':
          return Promise.resolve({
            groups: [
              { versions: [{ groupVersion: 'apps/v1' }] },
              { versions: [{ groupVersion: 'ray.io/v1' }] },
              { versions: [{ groupVersion: 'kubeflow.org/v1' }] },
            ],
          });
        case '/apis/apps/v1':
          return new Promise(resolve => {
            answerApps = resolve;
          });
        default:
          return new Promise(() => {});
      }
    });

    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: { kinds: [apps, rayJob] },
    });
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('/apis/apps/v1', expect.anything(), false, true)
    );
    // The next wave cancels the first run while its request is still open.
    rerender({ kinds: [apps, rayJob, mpiV1] });
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('/apis/kubeflow.org/v1', expect.anything(), false, true)
    );

    answerApps({ resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }] });
    await waitFor(() => expect(kindDiscovery(result.current, apps).phase).toBe('served'));
    expect(result.current.loading).toBe(true);
  });

  it('keeps the scope discovery reports, and reads a missing flag as namespaced', async () => {
    request.mockImplementation((path: string) =>
      path === '/api/v1'
        ? Promise.resolve({
            resources: [
              { name: 'namespaces', kind: 'Namespace', namespaced: false },
              { name: 'pods', kind: 'Pod', namespaced: true },
              // Older servers omit the field for namespaced kinds.
              { name: 'configmaps', kind: 'ConfigMap' },
            ],
          })
        : Promise.resolve({ groups: [] })
    );
    const namespace = { group: '', version: 'v1', kind: 'Namespace' };
    const configMap = { group: '', version: 'v1', kind: 'ConfigMap' };

    const { result } = renderHook(() => useServedKinds('cluster-a', [namespace, pod, configMap]));

    await waitFor(() => expect(result.current.loading).toBe(false));
    const entry = (kind: string) => result.current.served?.get(servedKindKey('', 'v1', kind));
    expect(entry('Namespace')).toEqual({ plural: 'namespaces', namespaced: false });
    expect(entry('Pod')).toEqual({ plural: 'pods', namespaced: true });
    expect(entry('ConfigMap')).toEqual({ plural: 'configmaps', namespaced: true });
  });

  it('reads core kinds from /api/v1, which is not part of /apis', async () => {
    mockDiscovery();

    const { result } = renderHook(() => useServedKinds('cluster-a', [pod]));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.served?.get(servedKindKey('', 'v1', 'Pod'))).toEqual({
      plural: 'pods',
      namespaced: true,
    });
  });

  it('keeps the real plural rather than one derived from the kind name', async () => {
    request.mockImplementation((path: string) =>
      path === '/apis'
        ? Promise.resolve({ groups: [{ versions: [{ groupVersion: 'milvus.io/v1beta1' }] }] })
        : Promise.resolve({
            resources: [{ name: 'milvuses', kind: 'Milvus', namespaced: true }],
          })
    );

    const { result } = renderHook(() =>
      useServedKinds('cluster-a', [{ group: 'milvus.io', version: 'v1beta1', kind: 'Milvus' }])
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(
      result.current.served?.get(servedKindKey('milvus.io', 'v1beta1', 'Milvus'))?.plural
    ).toBe('milvuses');
  });

  // Plurals and scope are answered per cluster, so one cluster's answers must
  // not be carried over to another.
  it('re-reads discovery when the cluster changes, not only when the kinds do', async () => {
    mockDiscovery();

    const { result, rerender } = renderHook(({ cluster }) => useServedKinds(cluster, [apps]), {
      initialProps: { cluster: 'cluster-a' },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(request).toHaveBeenCalledWith(
      '/apis',
      { cluster: 'cluster-a', timeout: 15000 },
      false,
      true
    );

    rerender({ cluster: 'cluster-b' });

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        '/apis',
        { cluster: 'cluster-b', timeout: 15000 },
        false,
        true
      )
    );
  });

  it('forgets the old cluster answers while the new cluster has not answered', async () => {
    mockDiscovery();
    const healthy = request.getMockImplementation()!;
    request.mockImplementation((path: string, params: { cluster: string }) =>
      params.cluster === 'cluster-b' ? new Promise(() => {}) : healthy(path)
    );

    const { result, rerender } = renderHook(({ cluster }) => useServedKinds(cluster, [apps]), {
      initialProps: { cluster: 'cluster-a' },
    });
    await waitFor(() => expect(result.current.answeredGroupVersions.has('apps/v1')).toBe(true));
    expect(result.current.served?.size).toBeGreaterThan(0);

    rerender({ cluster: 'cluster-b' });

    await waitFor(() => expect(result.current.served).toBeNull());
    expect(result.current.answeredGroupVersions.size).toBe(0);
    expect(result.current.failedGroupVersions.size).toBe(0);
    expect(kindDiscovery(result.current, apps)).toEqual({ phase: 'loading' });
  });

  it('settles instead of waiting forever when there is nothing to ask about', async () => {
    mockDiscovery();

    const { result } = renderHook(() => useServedKinds('cluster-a', []));

    // No kinds means no request, so loading has to clear on its own or the
    // caller waits on something that never happens.
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(request).not.toHaveBeenCalled();
  });

  it('settles when a wave drops the group that was still open, asking nothing new', async () => {
    request.mockImplementation((path: string) => {
      switch (path) {
        case '/apis':
          return Promise.resolve({
            groups: [
              { versions: [{ groupVersion: 'apps/v1' }] },
              { versions: [{ groupVersion: 'ray.io/v1' }] },
            ],
          });
        case '/apis/apps/v1':
          return Promise.resolve({
            resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
          });
        default:
          return new Promise(() => {});
      }
    });
    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: { kinds: [apps, rayJob] },
    });
    await waitFor(() => expect(result.current.answeredGroupVersions.has('apps/v1')).toBe(true));
    expect(result.current.loading).toBe(true);
    const calls = request.mock.calls.length;

    // Everything left to ask is already answered, and the first run is cancelled.
    rerender({ kinds: [apps] });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(request.mock.calls.length).toBe(calls);
    expect(kindDiscovery(result.current, apps).phase).toBe('served');
  });

  it('asks nothing for an empty cluster name', async () => {
    mockDiscovery();

    const { result } = renderHook(() => useServedKinds('', [apps]));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(request).not.toHaveBeenCalled();
  });

  it('does not ask again when the same kinds arrive in another order', async () => {
    mockDiscovery();
    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: { kinds: [apps, pod] },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    const settled = result.current;
    const calls = request.mock.calls.length;

    rerender({ kinds: [pod, apps] });

    expect(request.mock.calls.length).toBe(calls);
    expect(result.current).toBe(settled);
  });

  it('wraps a rejection that is not an Error', async () => {
    request.mockRejectedValue('boom');

    const { result } = renderHook(() => useServedKinds('cluster-a', [apps]));

    await waitFor(() => expect(result.current.error).toBeInstanceOf(Error));
    expect(result.current.error?.message).toBe('boom');
  });

  it('clears a previous error when the inputs change', async () => {
    request.mockRejectedValueOnce(new Error('discovery unreachable'));

    const { result, rerender } = renderHook(({ cluster }) => useServedKinds(cluster, [apps]), {
      initialProps: { cluster: 'cluster-a' },
    });
    await waitFor(() => expect(result.current.error?.message).toBe('discovery unreachable'));

    mockDiscovery();
    rerender({ cluster: 'cluster-b' });

    await waitFor(() => expect(result.current.error).toBeNull());
  });

  // One group failing must not discard what every other group answered.
  it('keeps the groups that answered when one group fails', async () => {
    request.mockImplementation((path: string) => {
      switch (path) {
        case '/apis':
          return Promise.resolve({
            groups: [
              { versions: [{ groupVersion: 'apps/v1' }] },
              { versions: [{ groupVersion: 'ray.io/v1' }] },
            ],
          });
        case '/apis/apps/v1':
          return Promise.resolve({
            resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
          });
        default:
          return Promise.reject(new Error('ray.io discovery timed out'));
      }
    });

    const { result } = renderHook(() => useServedKinds('cluster-a', [apps, rayJob]));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.served?.get(servedKindKey('apps', 'v1', 'Deployment'))?.plural).toBe(
      'deployments'
    );
    // The group that failed contributes no kinds, but says so rather than
    // passing for one the cluster does not have.
    expect(result.current.served?.has(servedKindKey('ray.io', 'v1', 'RayJob'))).toBe(false);
    expect(result.current.failedGroupVersions).toEqual(new Set(['ray.io/v1']));
    // Not fatal: apps/v1 answered, so there is a usable map.
    expect(result.current.error).toBeNull();
  });

  // The run for a previous cluster can still be in flight when the inputs
  // change, and its answers describe the wrong cluster.
  it('ignores a run that resolves after the cluster changed', async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    const firstGroups = new Promise(resolve => {
      resolveFirst = resolve;
    });
    request.mockImplementation((path: string, params: { cluster: string }) => {
      if (params.cluster === 'cluster-a') {
        return firstGroups;
      }
      switch (path) {
        case '/apis':
          return Promise.resolve({ groups: [{ versions: [{ groupVersion: 'apps/v1' }] }] });
        default:
          return Promise.resolve({
            resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
          });
      }
    });

    const { result, rerender } = renderHook(({ cluster }) => useServedKinds(cluster, [apps]), {
      initialProps: { cluster: 'cluster-a' },
    });

    rerender({ cluster: 'cluster-b' });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.served?.get(servedKindKey('apps', 'v1', 'Deployment'))?.plural).toBe(
      'deployments'
    );

    // cluster-a's discovery finally answers, naming a different plural. It must
    // not overwrite cluster-b's answer.
    resolveFirst({ groups: [{ versions: [{ groupVersion: 'apps/v1' }] }] });
    await firstGroups;

    expect(result.current.served?.get(servedKindKey('apps', 'v1', 'Deployment'))?.plural).toBe(
      'deployments'
    );
    expect(result.current.loading).toBe(false);
  });

  // Definitions arrive in waves, so the kind set grows and the effect re-runs.
  // Re-asking /apis and the groups already answered cost ~1.3s per cluster.
  it('asks only about group/versions it has not already resolved', async () => {
    mockDiscovery();

    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: {
        kinds: [apps] as ({ group: string; version: string; kind: string } | undefined)[],
      },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    const callsAfterFirst = request.mock.calls.map(call => call[0]);
    expect(callsAfterFirst).toEqual(['/apis', '/apis/apps/v1']);

    // The cluster's own CRs land, adding a kind in a group not asked about yet.
    rerender({ kinds: [apps, pod] });
    await waitFor(() => expect(result.current.loading).toBe(false));

    const paths = request.mock.calls.map(call => call[0]);
    // /apis is cached, and apps/v1 was already answered: only the new group.
    expect(paths).toEqual(['/apis', '/apis/apps/v1', '/api/v1']);
    expect(result.current.served?.get(servedKindKey('apps', 'v1', 'Deployment'))?.plural).toBe(
      'deployments'
    );
    expect(result.current.served?.get(servedKindKey('', 'v1', 'Pod'))?.plural).toBe('pods');
  });

  // The kind set grows while the first run is still in flight, which is the
  // usual case: the catalog resolves, then the cluster's CRs arrive.
  it('does not re-request a group/version while the first request is in flight', async () => {
    const resolvers: Array<() => void> = [];
    request.mockImplementation((path: string) => {
      if (path === '/apis') {
        return Promise.resolve({
          groups: [
            { versions: [{ groupVersion: 'apps/v1' }] },
            { versions: [{ groupVersion: 'kubeflow.org/v1' }] },
          ],
        });
      }
      return new Promise(resolve => {
        resolvers.push(() =>
          resolve({ resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }] })
        );
      });
    });

    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: {
        kinds: [apps] as ({ group: string; version: string; kind: string } | undefined)[],
      },
    });
    await waitFor(() => expect(request.mock.calls.length).toBeGreaterThan(1));

    // A second wave of definitions arrives before apps/v1 has answered.
    rerender({ kinds: [apps, mpiV1] });
    await waitFor(() =>
      expect(request.mock.calls.map(call => call[0])).toContain('/apis/kubeflow.org/v1')
    );

    resolvers.forEach(resolve => resolve());
    await waitFor(() => expect(result.current.loading).toBe(false));

    // apps/v1 asked once despite being wanted by both runs.
    const appsCalls = request.mock.calls.filter(call => call[0] === '/apis/apps/v1');
    expect(appsCalls).toHaveLength(1);
  });

  // A cached rejection would answer every later wave with the old failure, so
  // one hiccup would leave discovery dead for the life of the page.
  it('asks again after /apis fails, rather than caching the failure', async () => {
    let attempts = 0;
    request.mockImplementation((path: string) => {
      if (path === '/apis') {
        attempts++;
        return attempts === 1
          ? Promise.reject(new Error('api hiccup'))
          : Promise.resolve({ groups: [{ versions: [{ groupVersion: 'apps/v1' }] }] });
      }
      return Promise.resolve({
        resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
      });
    });

    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: {
        kinds: [apps] as ({ group: string; version: string; kind: string } | undefined)[],
      },
    });
    await waitFor(() => expect(result.current.error?.message).toBe('api hiccup'));

    // A later wave of definitions arrives once the network has recovered.
    rerender({ kinds: [apps, mpiV1] });

    await waitFor(() =>
      expect(result.current.served?.get(servedKindKey('apps', 'v1', 'Deployment'))?.plural).toBe(
        'deployments'
      )
    );
    expect(result.current.error).toBeNull();
    expect(attempts).toBe(2);
  });

  it('asks again when only the attempt changes after /apis failed', async () => {
    let apisCalls = 0;
    request.mockImplementation((path: string) => {
      if (path === '/apis') {
        apisCalls++;
        return apisCalls === 1
          ? Promise.reject(new Error('api hiccup'))
          : Promise.resolve({ groups: [{ versions: [{ groupVersion: 'apps/v1' }] }] });
      }
      return Promise.resolve({
        resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
      });
    });

    const { result, rerender } = renderHook(
      ({ attempt }) => useServedKinds('cluster-a', [apps], attempt),
      { initialProps: { attempt: 0 } }
    );
    await waitFor(() => expect(result.current.error?.message).toBe('api hiccup'));

    rerender({ attempt: 0 });
    expect(apisCalls).toBe(1);

    rerender({ attempt: 1 });
    await waitFor(() =>
      expect(result.current.served?.get(servedKindKey('apps', 'v1', 'Deployment'))?.plural).toBe(
        'deployments'
      )
    );
    expect(result.current.error).toBeNull();
    expect(apisCalls).toBe(2);
  });

  // Latent while a component mounts per cluster, but the hook takes a cluster
  // and a late answer must not write into whatever cache is current when it
  // lands.
  it('writes a late answer into the cache its request was made against', async () => {
    let releaseA: () => void = () => {};
    request.mockImplementation((path: string, params: { cluster: string }) => {
      if (path === '/apis') {
        return Promise.resolve({
          groups: [
            { versions: [{ groupVersion: 'apps/v1' }] },
            { versions: [{ groupVersion: 'kubeflow.org/v1' }] },
          ],
        });
      }
      if (path === '/apis/kubeflow.org/v1') {
        return Promise.resolve({
          resources: [{ name: 'pytorchjobs', kind: 'PyTorchJob', namespaced: true }],
        });
      }
      if (params.cluster === 'cluster-a') {
        return new Promise(resolve => {
          releaseA = () =>
            resolve({ resources: [{ name: 'a-plurals', kind: 'Deployment', namespaced: true }] });
        });
      }
      return Promise.resolve({
        resources: [{ name: 'b-plurals', kind: 'Deployment', namespaced: true }],
      });
    });

    const { result, rerender } = renderHook(
      ({ cluster, kinds }) => useServedKinds(cluster, kinds),
      {
        initialProps: {
          cluster: 'cluster-a',
          kinds: [apps] as ({ group: string; version: string; kind: string } | undefined)[],
        },
      }
    );
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));

    rerender({ cluster: 'cluster-b', kinds: [apps] });
    await waitFor(() =>
      expect(result.current.served?.get(servedKindKey('apps', 'v1', 'Deployment'))?.plural).toBe(
        'b-plurals'
      )
    );

    // cluster-a finally answers. Its run is cancelled, so this cannot reach
    // state directly: the damage is to the cache it writes into.
    releaseA();
    await new Promise(resolve => setTimeout(resolve, 20));

    // A later wave for cluster-b re-emits from that cache. Waiting on the kind
    // only this wave can produce proves the re-emit happened before asserting.
    rerender({ cluster: 'cluster-b', kinds: [apps, mpiV1] });
    await waitFor(() =>
      expect(result.current.served?.has(servedKindKey('kubeflow.org', 'v1', 'PyTorchJob'))).toBe(
        true
      )
    );
    expect(result.current.served?.get(servedKindKey('apps', 'v1', 'Deployment'))?.plural).toBe(
      'b-plurals'
    );
  });

  it('reports no map when discovery fails, so nothing is fetched on a guess', async () => {
    request.mockRejectedValue(new Error('discovery unreachable'));

    const { result } = renderHook(() => useServedKinds('cluster-a', [apps]));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.served).toBeNull();
    expect(result.current.error?.message).toBe('discovery unreachable');
  });
});

describe('groupVersionOf', () => {
  it('joins a group and a version, and leaves the core group as the bare version', () => {
    expect(groupVersionOf('apps', 'v1')).toBe('apps/v1');
    expect(groupVersionOf('', 'v1')).toBe('v1');
  });

  it('is the group/version of the key servedKindKey builds', () => {
    expect(servedKindKey('apps', 'v1', 'Deployment')).toBe('apps/v1/Deployment');
    expect(servedKindKey('', 'v1', 'Pod')).toBe('v1/Pod');
  });
});

describe('kindDiscovery', () => {
  const answered = {
    served: new Map([
      [servedKindKey('apps', 'v1', 'Deployment'), { plural: 'deployments', namespaced: true }],
    ]),
    failedGroupVersions: new Set<string>(),
    answeredGroupVersions: new Set(['v1', 'apps/v1']),
    loading: false,
    error: null,
  };

  it('is loading until the cluster has answered', () => {
    const unanswered = { ...answered, served: null, answeredGroupVersions: new Set<string>() };
    expect(kindDiscovery(undefined, apps)).toEqual({ phase: 'loading' });
    expect(kindDiscovery(unanswered, apps)).toEqual({ phase: 'loading' });
    expect(kindDiscovery({ ...unanswered, loading: true }, pod)).toEqual({ phase: 'loading' });
  });

  it('reports the served entry of the kind once answered', () => {
    expect(kindDiscovery(answered, apps)).toEqual({
      phase: 'served',
      served: { plural: 'deployments', namespaced: true },
    });
  });

  it('reports a kind the cluster does not serve as missing', () => {
    expect(kindDiscovery(answered, pod)).toEqual({ phase: 'missing' });
  });

  it('reports a failed discovery as failed, even while it is still loading', () => {
    expect(
      kindDiscovery({ ...answered, error: new Error('apis down'), loading: true }, apps)
    ).toEqual({
      phase: 'failed',
      forbidden: false,
    });
  });

  it('tells a discovery the cluster refused from one that broke', () => {
    const refused = Object.assign(new Error('forbidden'), { status: 403 });
    expect(kindDiscovery({ ...answered, error: refused }, apps)).toEqual({
      phase: 'failed',
      forbidden: true,
    });
    const broken = Object.assign(new Error('bad gateway'), { status: 502 });
    expect(kindDiscovery({ ...answered, error: broken }, apps)).toEqual({
      phase: 'failed',
      forbidden: false,
    });
  });

  it('settles a kind as soon as its own group/version answered, while others still load', () => {
    const partial = {
      ...answered,
      loading: true,
      answeredGroupVersions: new Set(['v1', 'apps/v1']),
    };
    expect(kindDiscovery(partial, apps).phase).toBe('served');
    expect(kindDiscovery(partial, pod)).toEqual({ phase: 'missing' });
    expect(kindDiscovery(partial, rayJob)).toEqual({ phase: 'loading' });
  });

  it('keeps a kind loading while its group/version is not answered, even when not loading', () => {
    // A new definition names a group/version the hook has not started asking about.
    const idle = { ...answered, answeredGroupVersions: new Set(['v1']) };
    expect(kindDiscovery(idle, rayJob)).toEqual({ phase: 'loading' });
    expect(kindDiscovery(idle, pod)).toEqual({ phase: 'missing' });
  });

  it('fails only the kinds of the group/version that did not answer', () => {
    const partial = { ...answered, failedGroupVersions: new Set(['apps/v1']) };
    expect(kindDiscovery(partial, apps)).toEqual({ phase: 'failed', forbidden: false });
    expect(kindDiscovery(partial, pod)).toEqual({ phase: 'missing' });
  });
});

describe('useServedKinds result', () => {
  it('keeps the same object between renders until an answer changes', async () => {
    mockDiscovery();
    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: { kinds: [apps] },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    const settled = result.current;

    // The caller rebuilds its kinds array every render; the answers do not change.
    rerender({ kinds: [apps] });
    expect(result.current).toBe(settled);
  });
});

describe('useServedKinds progress and timeout', () => {
  beforeEach(() => {
    request.mockReset();
  });

  it('publishes each group/version as it answers, before the slowest one', async () => {
    let releaseSlow: (value: unknown) => void = () => {};
    request.mockImplementation((path: string) => {
      switch (path) {
        case '/apis':
          return Promise.resolve({
            groups: [
              { versions: [{ groupVersion: 'apps/v1' }] },
              { versions: [{ groupVersion: 'ray.io/v1' }] },
            ],
          });
        case '/apis/apps/v1':
          return Promise.resolve({
            resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
          });
        default:
          return new Promise(resolve => {
            releaseSlow = resolve;
          });
      }
    });

    const { result } = renderHook(() => useServedKinds('cluster-a', [apps, rayJob]));

    await waitFor(() => expect(result.current.answeredGroupVersions.has('apps/v1')).toBe(true));
    expect(result.current.loading).toBe(true);
    expect(kindDiscovery(result.current, apps).phase).toBe('served');
    expect(kindDiscovery(result.current, rayJob).phase).toBe('loading');

    releaseSlow({ resources: [{ name: 'rayjobs', kind: 'RayJob', namespaced: true }] });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(kindDiscovery(result.current, rayJob).phase).toBe('served');
  });

  it('gives every discovery request a short timeout', async () => {
    mockDiscovery();
    const { result } = renderHook(() => useServedKinds('cluster-a', [apps]));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(request.mock.calls.length).toBeGreaterThan(1);
    for (const call of request.mock.calls) {
      expect(call[1]).toEqual({ cluster: 'cluster-a', timeout: 15000 });
    }
  });
});
