// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, renderHook, waitFor } from '@testing-library/react';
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
      { cluster: 'cluster-a', timeout: 15000, signal: expect.any(AbortSignal) },
      false,
      true
    );

    rerender({ cluster: 'cluster-b' });

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        '/apis',
        { cluster: 'cluster-b', timeout: 15000, signal: expect.any(AbortSignal) },
        false,
        true
      )
    );
  });

  it('settles instead of waiting forever when there is nothing to ask about', async () => {
    mockDiscovery();

    const { result } = renderHook(() => useServedKinds('cluster-a', []));

    // No kinds means no request, so loading has to clear on its own or the
    // caller waits on something that never happens.
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(request).not.toHaveBeenCalled();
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
    expect((result.current.groupVersionErrors.get('ray.io/v1') as Error).message).toBe(
      'ray.io discovery timed out'
    );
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

  // A group installed after the first /apis read must still be discovered.
  it('re-reads /apis for a group requested after the page loaded', async () => {
    let groups = [{ versions: [{ groupVersion: 'apps/v1' }] }];
    request.mockImplementation((path: string) => {
      switch (path) {
        case '/apis':
          return Promise.resolve({ groups });
        case '/apis/apps/v1':
          return Promise.resolve({
            resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
          });
        case '/apis/example.org/v1':
          return Promise.resolve({
            resources: [{ name: 'tasks', kind: 'Task', namespaced: true }],
          });
        default:
          return Promise.reject(new Error(`unexpected request: ${path}`));
      }
    });
    const task = { group: 'example.org', version: 'v1', kind: 'Task' };

    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: {
        kinds: [apps] as ({ group: string; version: string; kind: string } | undefined)[],
      },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));

    groups = [...groups, { versions: [{ groupVersion: 'example.org/v1' }] }];
    rerender({ kinds: [apps, task] });

    await waitFor(() =>
      expect(result.current.served?.get(servedKindKey('example.org', 'v1', 'Task'))).toEqual({
        plural: 'tasks',
        namespaced: true,
      })
    );
    expect(request.mock.calls.filter(call => call[0] === '/apis')).toHaveLength(2);
  });

  it('keeps the cached discovery and reports the group as failed when the refresh fails', async () => {
    let apisFails = false;
    request.mockImplementation((path: string) => {
      switch (path) {
        case '/apis':
          return apisFails
            ? Promise.reject(new Error('apis down'))
            : Promise.resolve({ groups: [{ versions: [{ groupVersion: 'apps/v1' }] }] });
        case '/apis/apps/v1':
          return Promise.resolve({
            resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
          });
        default:
          return Promise.reject(new Error(`unexpected request: ${path}`));
      }
    });
    const task = { group: 'example.org', version: 'v1', kind: 'Task' };

    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: {
        kinds: [apps] as ({ group: string; version: string; kind: string } | undefined)[],
      },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));

    apisFails = true;
    rerender({ kinds: [apps, task] });
    await waitFor(() =>
      expect(result.current.failedGroupVersions.has('example.org/v1')).toBe(true)
    );

    expect(result.current.error).toBeNull();
    expect(result.current.served?.has(servedKindKey('apps', 'v1', 'Deployment'))).toBe(true);
    // The kind the cached answer cannot vouch for is failed, with the reason
    // kept; the one it served stays served.
    expect((result.current.groupVersionErrors.get('example.org/v1') as Error).message).toBe(
      'apis down'
    );
    expect(kindDiscovery(result.current, task)).toEqual({ phase: 'failed', forbidden: false });
    expect(kindDiscovery(result.current, apps).phase).toBe('served');
  });

  describe('a failed /apis refresh keeps its status for the groups it cannot vouch for', () => {
    const task = { group: 'example.org', version: 'v1', kind: 'Task' };
    let apisFailure: Error | null;

    beforeEach(() => {
      apisFailure = null;
      request.mockImplementation((path: string) => {
        switch (path) {
          case '/apis':
            return apisFailure
              ? Promise.reject(apisFailure)
              : Promise.resolve({ groups: [{ versions: [{ groupVersion: 'apps/v1' }] }] });
          case '/apis/apps/v1':
            return Promise.resolve({
              resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
            });
          default:
            return Promise.reject(new Error(`unexpected request: ${path}`));
        }
      });
    });

    const refreshWith = async (failure: Error) => {
      const hook = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
        initialProps: { kinds: [apps] as (typeof apps | typeof task)[] },
      });
      await waitFor(() => expect(hook.result.current.loading).toBe(false));
      apisFailure = failure;
      hook.rerender({ kinds: [apps, task] });
      await waitFor(() =>
        expect(hook.result.current.failedGroupVersions.has('example.org/v1')).toBe(true)
      );
      return hook;
    };

    it('shows a refused refresh as not authorized, not as an error to retry', async () => {
      const { result } = await refreshWith(Object.assign(new Error('forbidden'), { status: 403 }));
      expect(kindDiscovery(result.current, task)).toEqual({ phase: 'failed', forbidden: true });
    });

    it('clears a refusal the group list gave once the list answers and lists the group', async () => {
      const rayJob = { group: 'ray.io', version: 'v1', kind: 'RayJob' };
      const { result, rerender } = await refreshWith(
        Object.assign(new Error('forbidden'), { status: 403 })
      );
      expect(kindDiscovery(result.current, task)).toEqual({ phase: 'failed', forbidden: true });

      // The group list answers now and lists the group, whose own read answers too.
      apisFailure = null;
      request.mockImplementation((path: string) => {
        switch (path) {
          case '/apis':
            return Promise.resolve({
              groups: [
                { versions: [{ groupVersion: 'apps/v1' }] },
                { versions: [{ groupVersion: 'example.org/v1' }] },
              ],
            });
          case '/apis/apps/v1':
            return Promise.resolve({
              resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
            });
          case '/apis/example.org/v1':
            return Promise.resolve({
              resources: [{ name: 'tasks', kind: 'Task', namespaced: true }],
            });
          default:
            return Promise.reject(new Error(`unexpected request: ${path}`));
        }
      });
      rerender({ kinds: [apps, task, rayJob] as never });
      await waitFor(() => expect(kindDiscovery(result.current, task).phase).toBe('served'));
      expect(result.current.failedGroupVersions.has('example.org/v1')).toBe(false);
    });

    it('keeps a broken refresh an error', async () => {
      const { result } = await refreshWith(
        Object.assign(new Error('bad gateway'), { status: 502 })
      );
      expect(kindDiscovery(result.current, task)).toEqual({ phase: 'failed', forbidden: false });
    });

    it('forgets the error once a later refresh answers', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const { result } = await refreshWith(
          Object.assign(new Error('bad gateway'), { status: 503 })
        );
        apisFailure = null;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(16_000);
        });
        await waitFor(() => expect(result.current.failedGroupVersions.size).toBe(0));
        expect(result.current.groupVersionErrors.size).toBe(0);
        expect(kindDiscovery(result.current, task)).toEqual({ phase: 'missing' });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('falls back to the last good discovery on every failed refresh', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let apisFails = false;
      request.mockImplementation((path: string) => {
        switch (path) {
          case '/apis':
            return apisFails
              ? Promise.reject(new Error('apis down'))
              : Promise.resolve({ groups: [{ versions: [{ groupVersion: 'apps/v1' }] }] });
          case '/apis/apps/v1':
            return Promise.resolve({
              resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
            });
          default:
            return Promise.reject(new Error(`unexpected request: ${path}`));
        }
      });

      const { result } = renderHook(() => useServedKinds('cluster-a', [apps, rayJob]));
      await waitFor(() => expect(result.current.loading).toBe(false));

      apisFails = true;
      const apisCalls = () => request.mock.calls.filter(call => call[0] === '/apis').length;
      for (const attempt of [2, 3]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(31_000);
        });
        await waitFor(() => expect(apisCalls()).toBeGreaterThanOrEqual(attempt));
        expect(apisCalls()).toBeLessThanOrEqual(attempt + 1);
        await waitFor(() => expect(result.current.failedGroupVersions.has('ray.io/v1')).toBe(true));
        expect(result.current.error).toBeNull();
        expect(result.current.served?.has(servedKindKey('apps', 'v1', 'Deployment'))).toBe(true);
        expect((result.current.groupVersionErrors.get('ray.io/v1') as Error).message).toBe(
          'apis down'
        );
        expect(kindDiscovery(result.current, rayJob)).toEqual({
          phase: 'failed',
          forbidden: false,
        });
        expect(kindDiscovery(result.current, apps).phase).toBe('served');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps /apis requests bounded while refreshes keep failing for an expired absent group', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let apisFails = false;
      request.mockImplementation((path: string) => {
        switch (path) {
          case '/apis':
            return apisFails
              ? Promise.reject(new Error('apis down'))
              : Promise.resolve({ groups: [{ versions: [{ groupVersion: 'apps/v1' }] }] });
          case '/apis/apps/v1':
            return Promise.resolve({
              resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
            });
          default:
            return Promise.reject(new Error(`unexpected request: ${path}`));
        }
      });

      const { result } = renderHook(() => useServedKinds('cluster-a', [apps, rayJob]));
      await waitFor(() => expect(result.current.loading).toBe(false));

      apisFails = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      // Small steps, so a retry with no delay would show as a burst of requests.
      for (let i = 0; i < 100; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
      }

      const apisCalls = request.mock.calls.filter(call => call[0] === '/apis').length;
      expect(apisCalls).toBeLessThanOrEqual(4);
      expect(result.current.failedGroupVersions.has('ray.io/v1')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears a failure once a later /apis answer shows the group is absent', async () => {
    let apisFails = false;
    request.mockImplementation((path: string) => {
      switch (path) {
        case '/apis':
          return apisFails
            ? Promise.reject(new Error('apis down'))
            : Promise.resolve({ groups: [{ versions: [{ groupVersion: 'apps/v1' }] }] });
        case '/apis/apps/v1':
          return Promise.resolve({
            resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
          });
        case '/api/v1':
          return Promise.resolve({ resources: [{ name: 'pods', kind: 'Pod', namespaced: true }] });
        default:
          return Promise.reject(new Error(`unexpected request: ${path}`));
      }
    });
    const task = { group: 'example.org', version: 'v1', kind: 'Task' };

    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: {
        kinds: [apps] as ({ group: string; version: string; kind: string } | undefined)[],
      },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));

    apisFails = true;
    rerender({ kinds: [apps, task] });
    await waitFor(() =>
      expect(result.current.failedGroupVersions.has('example.org/v1')).toBe(true)
    );

    apisFails = false;
    rerender({ kinds: [apps, task, pod] });
    await waitFor(() =>
      expect(result.current.served?.has(servedKindKey('', 'v1', 'Pod'))).toBe(true)
    );

    expect(result.current.failedGroupVersions.size).toBe(0);
  });

  it('does not re-read /apis for a group that is still absent', async () => {
    mockDiscovery();

    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: {
        kinds: [apps, rayJob] as ({ group: string; version: string; kind: string } | undefined)[],
      },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));

    rerender({ kinds: [apps, rayJob, pod] });
    await waitFor(() =>
      expect(result.current.served?.has(servedKindKey('', 'v1', 'Pod'))).toBe(true)
    );

    // Nothing newly requested can be missing, so /apis is not read again.
    expect(request.mock.calls.filter(call => call[0] === '/apis')).toHaveLength(1);
  });

  it('rechecks an absent group after expiry even when the requested groups stay the same', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let groups = [{ versions: [{ groupVersion: 'apps/v1' }] }];
      request.mockImplementation((path: string) => {
        switch (path) {
          case '/apis':
            return Promise.resolve({ groups });
          case '/apis/apps/v1':
            return Promise.resolve({
              resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
            });
          case '/apis/ray.io/v1':
            return Promise.resolve({
              resources: [{ name: 'rayjobs', kind: 'RayJob', namespaced: true }],
            });
          default:
            return Promise.reject(new Error(`unexpected request: ${path}`));
        }
      });

      const loadings: boolean[] = [];
      const { result } = renderHook(() => {
        const value = useServedKinds('cluster-a', [apps, rayJob]);
        loadings.push(value.loading);
        return value;
      });
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.served?.has(servedKindKey('ray.io', 'v1', 'RayJob'))).toBe(false);

      groups = [...groups, { versions: [{ groupVersion: 'ray.io/v1' }] }];
      const settled = loadings.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      expect(loadings.slice(settled)).not.toContain(true);

      await waitFor(() =>
        expect(result.current.served?.get(servedKindKey('ray.io', 'v1', 'RayJob'))?.plural).toBe(
          'rayjobs'
        )
      );
    } finally {
      vi.useRealTimers();
    }
  });

  describe('a kind missing from a group that already answered', () => {
    const rayCluster = { group: 'ray.io', version: 'v1', kind: 'RayCluster' };
    let rayResources: { name: string; kind: string; namespaced: boolean }[];
    const mockRay = (failure: () => Error | null = () => null) =>
      request.mockImplementation((path: string) => {
        switch (path) {
          case '/apis':
            return Promise.resolve({ groups: [{ versions: [{ groupVersion: 'ray.io/v1' }] }] });
          case '/apis/ray.io/v1':
            return failure()
              ? Promise.reject(failure())
              : Promise.resolve({ resources: rayResources });
          default:
            return Promise.reject(new Error(`unexpected request: ${path}`));
        }
      });
    const groupReads = () => request.mock.calls.filter(call => call[0] === '/apis/ray.io/v1');

    beforeEach(() => {
      rayResources = [{ name: 'rayclusters', kind: 'RayCluster', namespaced: true }];
    });

    it('is read again after expiry, so a CRD installed later is found without a remount', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        mockRay();
        const loadings: boolean[] = [];
        const { result } = renderHook(() => {
          const value = useServedKinds('cluster-a', [rayCluster, rayJob]);
          loadings.push(value.loading);
          return value;
        });
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.served?.has(servedKindKey('ray.io', 'v1', 'RayJob'))).toBe(false);
        expect(kindDiscovery(result.current, rayJob)).toEqual({ phase: 'missing' });

        rayResources = [...rayResources, { name: 'rayjobs', kind: 'RayJob', namespaced: true }];
        const settled = loadings.length;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(31_000);
        });
        expect(loadings.slice(settled)).not.toContain(true);
        await waitFor(() => expect(kindDiscovery(result.current, rayJob).phase).toBe('served'));
        expect(kindDiscovery(result.current, rayCluster).phase).toBe('served');
      } finally {
        vi.useRealTimers();
      }
    });

    it('drops a kind whose CRD is gone when the group is read again, and keeps other groups', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const rayService = { group: 'ray.io', version: 'v1', kind: 'RayService' };
        let rayResources = [
          { name: 'rayclusters', kind: 'RayCluster', namespaced: true },
          { name: 'rayservices', kind: 'RayService', namespaced: true },
        ];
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
            case '/apis/ray.io/v1':
              return Promise.resolve({ resources: rayResources });
            default:
              return Promise.reject(new Error(`unexpected request: ${path}`));
          }
        });
        // RayJob is never served, which is what makes the group be read again.
        const { result } = renderHook(() =>
          useServedKinds('cluster-a', [apps, rayCluster, rayService, rayJob])
        );
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(kindDiscovery(result.current, rayService).phase).toBe('served');

        rayResources = rayResources.slice(0, 1);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(31_000);
        });
        await waitFor(() =>
          expect(kindDiscovery(result.current, rayService)).toEqual({ phase: 'missing' })
        );
        expect(kindDiscovery(result.current, rayCluster).phase).toBe('served');
        expect(kindDiscovery(result.current, apps).phase).toBe('served');
      } finally {
        vi.useRealTimers();
      }
    });

    it('forgets a group the cluster stops listing, without asking again in a loop', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const jobSet = { group: 'jobset.x-k8s.io', version: 'v1alpha2', kind: 'JobSet' };
        let groups = [{ versions: [{ groupVersion: 'ray.io/v1' }] }];
        request.mockImplementation((path: string) => {
          switch (path) {
            case '/apis':
              return Promise.resolve({ groups });
            case '/apis/ray.io/v1':
              return Promise.resolve({ resources: rayResources });
            default:
              return Promise.reject(new Error(`unexpected request: ${path}`));
          }
        });
        const apisReads = () => request.mock.calls.filter(call => call[0] === '/apis').length;

        // RayJob and JobSet are missing, so the groups are looked at again.
        const { result } = renderHook(() =>
          useServedKinds('cluster-a', [rayCluster, rayJob, jobSet])
        );
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(kindDiscovery(result.current, rayCluster).phase).toBe('served');
        expect(apisReads()).toBe(1);

        // The last Ray CRD is removed.
        groups = [];
        await act(async () => {
          await vi.advanceTimersByTimeAsync(31_000);
        });
        await waitFor(() =>
          expect(kindDiscovery(result.current, rayCluster)).toEqual({ phase: 'missing' })
        );
        const afterRemoval = apisReads();
        expect(afterRemoval).toBeLessThanOrEqual(3);

        // Nothing is due for another interval, so nothing is asked meanwhile.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20_000);
        });
        expect(apisReads()).toBe(afterRemoval);
        expect(result.current.failedGroupVersions.size).toBe(0);

        // Installed again, it is found after the interval.
        groups = [{ versions: [{ groupVersion: 'ray.io/v1' }] }];
        await act(async () => {
          await vi.advanceTimersByTimeAsync(31_000);
        });
        await waitFor(() => expect(kindDiscovery(result.current, rayCluster).phase).toBe('served'));
      } finally {
        vi.useRealTimers();
      }
    });

    it('is not read again while every requested kind is served', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        mockRay();
        const { result } = renderHook(() => useServedKinds('cluster-a', [rayCluster]));
        await waitFor(() => expect(result.current.loading).toBe(false));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(120_000);
        });
        expect(groupReads()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      [403, true],
      [503, false],
    ])(
      'keeps what the group served and fails the kinds it lacked when a refresh answers %i',
      async (status, forbidden) => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          let failure: Error | null = null;
          mockRay(() => failure);
          const { result } = renderHook(() => useServedKinds('cluster-a', [rayCluster, rayJob]));
          await waitFor(() => expect(result.current.loading).toBe(false));
          expect(kindDiscovery(result.current, rayJob)).toEqual({ phase: 'missing' });

          // RayJob is installed, but the read that would show it fails.
          rayResources = [...rayResources, { name: 'rayjobs', kind: 'RayJob', namespaced: true }];
          failure = Object.assign(new Error('refresh failed'), { status });
          await act(async () => {
            await vi.advanceTimersByTimeAsync(31_000);
          });
          expect(groupReads()).toHaveLength(2);
          expect(result.current.failedGroupVersions).toEqual(new Set(['ray.io/v1']));
          expect((result.current.groupVersionErrors.get('ray.io/v1') as Error).message).toBe(
            'refresh failed'
          );
          expect(kindDiscovery(result.current, rayCluster).phase).toBe('served');
          expect(kindDiscovery(result.current, rayJob)).toEqual({ phase: 'failed', forbidden });

          failure = null;
          await act(async () => {
            await vi.advanceTimersByTimeAsync(121_000);
          });
          if (forbidden) {
            // A refusal is the user's permissions: it is not asked again.
            expect(groupReads()).toHaveLength(2);
            expect(kindDiscovery(result.current, rayJob)).toEqual({ phase: 'failed', forbidden });
            return;
          }
          // A transient failure is tried again on the same clock, and a good read
          // clears it.
          await waitFor(() => expect(kindDiscovery(result.current, rayJob).phase).toBe('served'));
          expect(result.current.failedGroupVersions.size).toBe(0);
          expect(result.current.groupVersionErrors.size).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      }
    );

    it('stops reporting the failure once no requested kind is missing from the answer', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        let failure: Error | null = null;
        mockRay(() => failure);
        const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
          initialProps: { kinds: [rayCluster, rayJob] },
        });
        await waitFor(() => expect(result.current.loading).toBe(false));
        failure = new Error('refresh failed');
        await act(async () => {
          await vi.advanceTimersByTimeAsync(31_000);
        });
        expect(result.current.failedGroupVersions.size).toBe(1);

        rerender({ kinds: [rayCluster] });
        await waitFor(() => expect(result.current.failedGroupVersions.size).toBe(0));
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('a failing group that no definition requests any more', () => {
    const failingRay = () =>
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
            return Promise.reject(Object.assign(new Error('forbidden'), { status: 403 }));
        }
      });

    it('stops being reported once its last definition is gone, and again when it returns', async () => {
      failingRay();
      const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
        initialProps: { kinds: [apps, rayJob] },
      });
      await waitFor(() =>
        expect(result.current.failedGroupVersions).toEqual(new Set(['ray.io/v1']))
      );
      expect(result.current.groupVersionErrors.has('ray.io/v1')).toBe(true);

      rerender({ kinds: [apps] });
      await waitFor(() => expect(result.current.failedGroupVersions.size).toBe(0));
      expect(result.current.groupVersionErrors.size).toBe(0);
      expect(kindDiscovery(result.current, apps).phase).toBe('served');

      rerender({ kinds: [apps, rayJob] });
      await waitFor(() =>
        expect(result.current.failedGroupVersions).toEqual(new Set(['ray.io/v1']))
      );
    });

    it('is not reported when nothing is requested at all', async () => {
      failingRay();
      const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
        initialProps: { kinds: [rayJob] as (typeof rayJob)[] },
      });
      await waitFor(() =>
        expect(result.current.failedGroupVersions).toEqual(new Set(['ray.io/v1']))
      );

      rerender({ kinds: [] });
      await waitFor(() => expect(result.current.failedGroupVersions.size).toBe(0));
      expect(result.current.groupVersionErrors.size).toBe(0);
    });
  });

  it('keeps requests bounded while a listed group keeps failing its resource request', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let groups = [{ versions: [{ groupVersion: 'apps/v1' }] }];
      request.mockImplementation((path: string) => {
        switch (path) {
          case '/apis':
            return Promise.resolve({ groups });
          case '/apis/apps/v1':
            return Promise.resolve({
              resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
            });
          default:
            return Promise.reject(new Error(`unavailable: ${path}`));
        }
      });

      const { result } = renderHook(() => useServedKinds('cluster-a', [apps, rayJob]));
      await waitFor(() => expect(result.current.loading).toBe(false));

      groups = [...groups, { versions: [{ groupVersion: 'ray.io/v1' }] }];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      // Small steps, so a retry with no delay would show as a burst of requests.
      for (let i = 0; i < 100; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40_000);
      });

      const rayCalls = request.mock.calls.filter(call => call[0] === '/apis/ray.io/v1').length;
      expect(rayCalls).toBeGreaterThan(1);
      expect(rayCalls).toBeLessThanOrEqual(6);
      expect(result.current.failedGroupVersions.has('ray.io/v1')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('discovers again from scratch when the attempt changes, even within the expiry of an absent group', async () => {
    let groups = [{ versions: [{ groupVersion: 'apps/v1' }] }];
    request.mockImplementation((path: string) => {
      switch (path) {
        case '/apis':
          return Promise.resolve({ groups });
        case '/apis/apps/v1':
          return Promise.resolve({
            resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
          });
        case '/apis/ray.io/v1':
          return Promise.resolve({
            resources: [{ name: 'rayjobs', kind: 'RayJob', namespaced: true }],
          });
        default:
          return Promise.reject(new Error(`unexpected request: ${path}`));
      }
    });

    const { result, rerender } = renderHook(
      ({ attempt }) => useServedKinds('cluster-a', [apps, rayJob], attempt),
      { initialProps: { attempt: 0 } }
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(kindDiscovery(result.current, rayJob).phase).toBe('missing');
    const appsReads = () =>
      request.mock.calls.filter(([requested]) => requested === '/apis/apps/v1').length;
    expect(appsReads()).toBe(1);

    // ray.io is installed a moment later, well inside the expiry of the answer.
    groups = [...groups, { versions: [{ groupVersion: 'ray.io/v1' }] }];
    rerender({ attempt: 1 });

    await waitFor(() => expect(kindDiscovery(result.current, rayJob).phase).toBe('served'));
    expect(appsReads()).toBe(2);
  });

  it('keeps the cache when the attempt stays the same', async () => {
    mockDiscovery();
    const { result, rerender } = renderHook(
      ({ attempt }) => useServedKinds('cluster-a', [apps], attempt),
      { initialProps: { attempt: 3 } }
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    const calls = request.mock.calls.length;
    rerender({ attempt: 3 });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(request.mock.calls.length).toBe(calls);
  });

  it('asks about an absent group again once its answer has expired', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let groups = [{ versions: [{ groupVersion: 'apps/v1' }] }];
      request.mockImplementation((path: string) => {
        switch (path) {
          case '/apis':
            return Promise.resolve({ groups });
          case '/apis/apps/v1':
            return Promise.resolve({
              resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
            });
          case '/apis/ray.io/v1':
            return Promise.resolve({
              resources: [{ name: 'rayjobs', kind: 'RayJob', namespaced: true }],
            });
          default:
            return Promise.reject(new Error(`unexpected request: ${path}`));
        }
      });

      const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
        initialProps: {
          kinds: [apps, rayJob] as ({ group: string; version: string; kind: string } | undefined)[],
        },
      });
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.served?.has(servedKindKey('ray.io', 'v1', 'RayJob'))).toBe(false);

      // ray.io is now installed and the earlier answer has expired.
      groups = [...groups, { versions: [{ groupVersion: 'ray.io/v1' }] }];
      vi.setSystemTime(Date.now() + 60_000);
      rerender({ kinds: [apps, rayJob, pod] });

      await waitFor(() =>
        expect(result.current.served?.get(servedKindKey('ray.io', 'v1', 'RayJob'))?.plural).toBe(
          'rayjobs'
        )
      );
    } finally {
      vi.useRealTimers();
    }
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
    groupVersionErrors: new Map<string, unknown>(),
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

  it('tells a group/version the cluster refused from one that broke', () => {
    const failed = (status: number) => ({
      ...answered,
      failedGroupVersions: new Set(['ray.io/v1']),
      groupVersionErrors: new Map([['ray.io/v1', Object.assign(new Error('x'), { status })]]),
    });
    expect(kindDiscovery(failed(403), rayJob)).toEqual({ phase: 'failed', forbidden: true });
    expect(kindDiscovery(failed(502), rayJob)).toEqual({ phase: 'failed', forbidden: false });
    expect(
      kindDiscovery(
        { ...answered, failedGroupVersions: new Set(['ray.io/v1']), groupVersionErrors: new Map() },
        rayJob
      )
    ).toEqual({ phase: 'failed', forbidden: false });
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
    const partial = { ...answered, failedGroupVersions: new Set(['ray.io/v1']) };
    expect(kindDiscovery(partial, rayJob)).toEqual({ phase: 'failed', forbidden: false });
    expect(kindDiscovery(partial, pod)).toEqual({ phase: 'missing' });
    expect(kindDiscovery(partial, apps).phase).toBe('served');
  });

  it('keeps a kind its group served as served when a later refresh of that group failed', () => {
    const refreshFailed = {
      ...answered,
      failedGroupVersions: new Set(['apps/v1']),
      groupVersionErrors: new Map([['apps/v1', Object.assign(new Error('x'), { status: 503 })]]),
    };
    expect(kindDiscovery(refreshFailed, apps).phase).toBe('served');
    // A kind that group did not serve before is the one the refresh could not
    // settle.
    expect(kindDiscovery(refreshFailed, { ...apps, kind: 'StatefulSet' })).toEqual({
      phase: 'failed',
      forbidden: false,
    });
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

  it('ends a group request that timed out as a failed group, not as endless loading', async () => {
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
          return Promise.reject(new Error('Request timed out'));
      }
    });
    const { result } = renderHook(() => useServedKinds('cluster-a', [apps, rayJob]));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(kindDiscovery(result.current, apps).phase).toBe('served');
    expect(result.current.failedGroupVersions.has('ray.io/v1')).toBe(true);
    expect(kindDiscovery(result.current, rayJob)).toEqual({ phase: 'failed', forbidden: false });
  });

  it('ends a group listing that timed out as an error for every kind', async () => {
    request.mockRejectedValue(new Error('Request timed out'));
    const { result } = renderHook(() => useServedKinds('cluster-a', [apps]));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.error?.message).toBe('Request timed out');
    expect(kindDiscovery(result.current, apps)).toEqual({ phase: 'failed', forbidden: false });
  });

  it('counts a group the cluster does not serve as answered, so its kind reads as missing', async () => {
    request.mockImplementation((path: string) => {
      switch (path) {
        case '/apis':
          return Promise.resolve({ groups: [{ versions: [{ groupVersion: 'apps/v1' }] }] });
        case '/apis/apps/v1':
          return Promise.resolve({
            resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
          });
        default:
          return Promise.reject(new Error(`unexpected request: ${path}`));
      }
    });
    const { result } = renderHook(() => useServedKinds('cluster-a', [apps, rayJob]));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.answeredGroupVersions.has('ray.io/v1')).toBe(true);
    expect(result.current.failedGroupVersions.has('ray.io/v1')).toBe(false);
    expect(kindDiscovery(result.current, rayJob).phase).toBe('missing');
  });

  it('gives every discovery request a short timeout', async () => {
    mockDiscovery();
    const { result } = renderHook(() => useServedKinds('cluster-a', [apps]));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(request.mock.calls.length).toBeGreaterThan(1);
    for (const call of request.mock.calls) {
      expect(call[1]).toEqual({
        cluster: 'cluster-a',
        timeout: 15000,
        signal: expect.any(AbortSignal),
      });
    }
  });

  describe('a response that stalls after its headers', () => {
    // What the client's own timeout misses: the request promise never settles.
    const stalled = (signals: AbortSignal[]) =>
      request.mockImplementation((path: string, params: { signal: AbortSignal }) => {
        signals.push(params.signal);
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

    it('ends as a timeout for that group only, and aborts the request', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const signals: AbortSignal[] = [];
        stalled(signals);
        const { result } = renderHook(() => useServedKinds('cluster-a', [apps, rayJob]));
        await waitFor(() => expect(kindDiscovery(result.current, apps).phase).toBe('served'));
        expect(result.current.loading).toBe(true);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(15_000);
        });
        await waitFor(() => expect(result.current.failedGroupVersions.has('ray.io/v1')).toBe(true));

        const timeout = result.current.groupVersionErrors.get('ray.io/v1') as Error & {
          status: number;
        };
        expect(timeout.status).toBe(408);
        expect(kindDiscovery(result.current, rayJob)).toEqual({
          phase: 'failed',
          forbidden: false,
        });
        expect(kindDiscovery(result.current, apps).phase).toBe('served');
        expect(result.current.loading).toBe(false);
        expect(signals.filter(signal => signal.aborted)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ends a stalled /apis as an error', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        request.mockImplementation(() => new Promise(() => {}));
        const { result } = renderHook(() => useServedKinds('cluster-a', [apps]));
        expect(result.current.loading).toBe(true);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(15_000);
        });
        await waitFor(() => expect(result.current.error).not.toBeNull());
        expect((result.current.error as Error & { status: number }).status).toBe(408);
        expect(kindDiscovery(result.current, apps)).toEqual({ phase: 'failed', forbidden: false });
        expect(result.current.loading).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('leaves nothing to abort when the responses are quick', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const signals: AbortSignal[] = [];
        request.mockImplementation((path: string, params: { signal: AbortSignal }) => {
          signals.push(params.signal);
          return path === '/apis'
            ? Promise.resolve({ groups: [{ versions: [{ groupVersion: 'apps/v1' }] }] })
            : Promise.resolve({
                resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
              });
        });
        const { result } = renderHook(() => useServedKinds('cluster-a', [apps]));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(signals.length).toBeGreaterThan(1);
        expect(signals.some(signal => signal.aborted)).toBe(false);
        expect(result.current.error).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('useServedKinds concurrent runs and failed refreshes', () => {
  const rayCluster = { group: 'ray.io', version: 'v1', kind: 'RayCluster' };
  const jobSet = { group: 'foo.io', version: 'v1', kind: 'Foo' };
  const apisCount = () => request.mock.calls.filter(call => call[0] === '/apis').length;

  beforeEach(() => {
    request.mockReset();
  });

  // The group answered, then a later /apis answer stopped listing it while it
  // was not due, and the /apis request at its due time fails. Without a new time
  // for the group it was due again at once, and each pass asked /apis again.
  it('does not ask /apis in a loop when the refresh of an answered group fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const actEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;
    try {
      let groups: { versions: { groupVersion: string }[] }[] = [
        { versions: [{ groupVersion: 'ray.io/v1' }] },
      ];
      let apisFails = false;
      request.mockImplementation((path: string) => {
        if (path === '/apis') {
          // A loop would otherwise run until memory is gone: after this many
          // requests the next one never answers, which ends the loop.
          if (apisCount() > 60) {
            return new Promise(() => {});
          }
          return apisFails ? Promise.reject(new Error('apis down')) : Promise.resolve({ groups });
        }
        if (path === '/apis/ray.io/v1') {
          return Promise.resolve({
            resources: [{ name: 'rayclusters', kind: 'RayCluster', namespaced: true }],
          });
        }
        return Promise.reject(new Error(`unexpected request: ${path}`));
      });
      const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
        initialProps: { kinds: [rayCluster, rayJob] as (typeof rayCluster)[] },
      });
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(kindDiscovery(result.current, rayCluster).phase).toBe('served');

      // At 15 seconds a new absent group is asked about, and the fresh /apis answer
      // no longer lists ray.io. It is not due yet, so it is left as it was.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      groups = [];
      rerender({ kinds: [rayCluster, rayJob, jobSet] });
      await waitFor(() => expect(kindDiscovery(result.current, jobSet).phase).toBe('missing'));

      // Time moves outside act in small steps, so every timer is followed by the
      // effect it triggers, as in a browser.
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      apisFails = true;
      await vi.advanceTimersByTimeAsync(14_000);
      const before = apisCount();
      for (let step = 0; step < 30; step += 1) {
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(apisCount() - before).toBeLessThanOrEqual(3);
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
        actEnvironment;
      vi.useRealTimers();
    }
  });

  // Three runs are waiting on the first /apis answer when it arrives. The second
  // refreshes it, and the third has to share that refresh instead of opening its
  // own.
  it('shares a refresh that a newer run has already opened', async () => {
    let release!: (answer: unknown) => void;
    const first = new Promise(resolve => {
      release = resolve;
    });
    request.mockImplementation((path: string) => {
      if (path !== '/apis') {
        return Promise.reject(new Error(`unexpected request: ${path}`));
      }
      return apisCount() === 1 ? first : Promise.resolve({ groups: [] });
    });
    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: { kinds: [rayCluster] as (typeof rayCluster)[] },
    });
    rerender({ kinds: [rayCluster, jobSet] });
    rerender({ kinds: [rayCluster, jobSet, apps] });
    expect(apisCount()).toBe(1);

    await act(async () => release({ groups: [] }));
    await waitFor(() => expect(result.current.loading).toBe(false));

    // The first answer, and one refresh that all three runs share.
    expect(apisCount()).toBe(2);
    expect(kindDiscovery(result.current, rayCluster).phase).toBe('missing');
    expect(kindDiscovery(result.current, jobSet).phase).toBe('missing');
    expect(kindDiscovery(result.current, apps).phase).toBe('missing');
  });

  // The run that opened a group's request is replaced while it is in flight. The
  // run that joined it has to publish the group as soon as it answers, not when
  // the slowest group of its own run does.
  it('publishes a group a replaced run asked about as soon as it answers', async () => {
    let releaseRay!: (answer: unknown) => void;
    const rayAnswer = new Promise(resolve => {
      releaseRay = resolve;
    });
    let releaseFoo!: (answer: unknown) => void;
    const fooAnswer = new Promise(resolve => {
      releaseFoo = resolve;
    });
    request.mockImplementation((path: string) => {
      switch (path) {
        case '/apis':
          return Promise.resolve({
            groups: [
              { versions: [{ groupVersion: 'ray.io/v1' }] },
              { versions: [{ groupVersion: 'foo.io/v1' }] },
            ],
          });
        case '/apis/ray.io/v1':
          return rayAnswer;
        case '/apis/foo.io/v1':
          return fooAnswer;
        default:
          return Promise.reject(new Error(`unexpected request: ${path}`));
      }
    });
    const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
      initialProps: { kinds: [rayCluster] as (typeof rayCluster)[] },
    });
    await waitFor(() =>
      expect(request.mock.calls.some(call => call[0] === '/apis/ray.io/v1')).toBe(true)
    );

    // The effect runs again for the added kind, and the ray.io request is still in
    // flight, so the new run joins it.
    rerender({ kinds: [rayCluster, jobSet] });
    await waitFor(() =>
      expect(request.mock.calls.some(call => call[0] === '/apis/foo.io/v1')).toBe(true)
    );

    await act(async () =>
      releaseRay({ resources: [{ name: 'rayclusters', kind: 'RayCluster', namespaced: true }] })
    );
    await waitFor(() => expect(kindDiscovery(result.current, rayCluster).phase).toBe('served'));
    // foo.io has not answered, so the run is still going.
    expect(result.current.loading).toBe(true);

    await act(async () =>
      releaseFoo({ resources: [{ name: 'foos', kind: 'Foo', namespaced: true }] })
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
  });

  // A refusal is the user's permissions, so asking again only sends the same
  // denied request. It waits for a new attempt instead.
  it('does not ask again for a group the cluster refused, until the attempt changes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const refusedReads = () =>
        request.mock.calls.filter(call => call[0] === '/apis/ray.io/v1').length;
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
          case '/apis/ray.io/v1':
            return Promise.reject(Object.assign(new Error('forbidden'), { status: 403 }));
          default:
            return Promise.reject(new Error(`unexpected request: ${path}`));
        }
      });
      const { result, rerender } = renderHook(
        ({ kinds, attempt }) => useServedKinds('cluster-a', kinds, attempt),
        { initialProps: { kinds: [apps, rayJob] as (typeof apps)[], attempt: 0 } }
      );
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(kindDiscovery(result.current, rayJob)).toEqual({ phase: 'failed', forbidden: true });
      expect(refusedReads()).toBe(1);

      // Neither the clock nor another kind arriving asks again.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      rerender({ kinds: [apps, rayJob, { ...apps, kind: 'StatefulSet' }], attempt: 0 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(refusedReads()).toBe(1);
      expect(kindDiscovery(result.current, rayJob)).toEqual({ phase: 'failed', forbidden: true });

      // A new attempt starts from scratch, so the group is asked once more.
      rerender({ kinds: [apps, rayJob, { ...apps, kind: 'StatefulSet' }], attempt: 1 });
      await waitFor(() => expect(refusedReads()).toBe(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports kinds as missing once their group is gone, whichever group asked again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const rayKinds = ['RayCluster', 'RayJob', 'RayService'].map(kind => ({
        group: 'ray.io',
        version: 'v1',
        kind,
      }));
      const jobSet = { group: 'jobset.x-k8s.io', version: 'v1alpha2', kind: 'JobSet' };
      let rayInstalled = true;
      const reads = (path: string) => request.mock.calls.filter(call => call[0] === path).length;
      request.mockImplementation((path: string) => {
        switch (path) {
          case '/apis':
            return Promise.resolve({
              groups: [
                { versions: [{ groupVersion: 'apps/v1' }] },
                ...(rayInstalled ? [{ versions: [{ groupVersion: 'ray.io/v1' }] }] : []),
              ],
            });
          case '/apis/apps/v1':
            return Promise.resolve({
              resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
            });
          case '/apis/ray.io/v1':
            return Promise.resolve({
              resources: rayKinds.map(({ kind }) => ({
                name: `${kind.toLowerCase()}s`,
                kind,
                namespaced: true,
              })),
            });
          default:
            return Promise.reject(new Error(`unexpected request: ${path}`));
        }
      });
      const { result } = renderHook(() => useServedKinds('cluster-a', [apps, ...rayKinds, jobSet]));
      await waitFor(() => expect(result.current.loading).toBe(false));
      for (const kind of rayKinds) {
        expect(kindDiscovery(result.current, kind).phase).toBe('served');
      }

      // Ray is removed. Only JobSet, which is missing, is due to be asked again.
      rayInstalled = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      await waitFor(() => expect(kindDiscovery(result.current, rayKinds[0]).phase).toBe('missing'));
      for (const kind of rayKinds) {
        expect(kindDiscovery(result.current, kind).phase).toBe('missing');
      }
      expect(kindDiscovery(result.current, apps).phase).toBe('served');
      expect(reads('/apis')).toBe(2);

      // Ray is put back: the normal recheck finds it, without a loop in between.
      rayInstalled = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      await waitFor(() => expect(kindDiscovery(result.current, rayKinds[0]).phase).toBe('served'));
      expect(reads('/apis')).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears a refusal of the first read once the group list confirms the group was removed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const jobSet = { group: 'jobset.x-k8s.io', version: 'v1alpha2', kind: 'JobSet' };
      let installed = true;
      let readable = false;
      request.mockImplementation((path: string) => {
        switch (path) {
          case '/apis':
            return Promise.resolve({
              groups: installed ? [{ versions: [{ groupVersion: 'ray.io/v1' }] }] : [],
            });
          case '/apis/ray.io/v1':
            return readable
              ? Promise.resolve({
                  resources: [{ name: 'rayjobs', kind: 'RayJob', namespaced: true }],
                })
              : Promise.reject(Object.assign(new Error('forbidden'), { status: 403 }));
          default:
            return Promise.reject(new Error(`unexpected request: ${path}`));
        }
      });
      const { result } = renderHook(() => useServedKinds('cluster-a', [rayJob, jobSet]));
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(kindDiscovery(result.current, rayJob)).toEqual({ phase: 'failed', forbidden: true });

      // Ray is removed, which the group list confirms on the refresh JobSet is due.
      installed = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      await waitFor(() => expect(kindDiscovery(result.current, rayJob).phase).toBe('missing'));

      // Ray is installed again, with permission, and the normal recheck finds it.
      installed = true;
      readable = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      await waitFor(() => expect(kindDiscovery(result.current, rayJob).phase).toBe('served'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps what a group served when the group list fails, as that says nothing about removal', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const jobSet = { group: 'jobset.x-k8s.io', version: 'v1alpha2', kind: 'JobSet' };
      let apisStatus = 200;
      request.mockImplementation((path: string) => {
        switch (path) {
          case '/apis':
            return apisStatus === 200
              ? Promise.resolve({ groups: [{ versions: [{ groupVersion: 'ray.io/v1' }] }] })
              : Promise.reject(Object.assign(new Error('unavailable'), { status: apisStatus }));
          case '/apis/ray.io/v1':
            return Promise.resolve({
              resources: [{ name: 'rayjobs', kind: 'RayJob', namespaced: true }],
            });
          default:
            return Promise.reject(new Error(`unexpected request: ${path}`));
        }
      });
      const { result } = renderHook(() => useServedKinds('cluster-a', [rayJob, jobSet]));
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(kindDiscovery(result.current, rayJob).phase).toBe('served');

      apisStatus = 503;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      expect(kindDiscovery(result.current, rayJob).phase).toBe('served');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not bring back kinds from a read that finishes after the group was removed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const jobSet = { group: 'jobset.x-k8s.io', version: 'v1alpha2', kind: 'JobSet' };
      let apisCalls = 0;
      let lateRead: (value: unknown) => void = () => {};
      request.mockImplementation((path: string) => {
        switch (path) {
          case '/apis':
            apisCalls++;
            return Promise.resolve({
              groups: [
                { versions: [{ groupVersion: 'apps/v1' }] },
                ...(apisCalls === 1 ? [{ versions: [{ groupVersion: 'ray.io/v1' }] }] : []),
              ],
            });
          case '/apis/apps/v1':
            return Promise.resolve({
              resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }],
            });
          case '/apis/ray.io/v1':
            return new Promise(resolve => {
              lateRead = resolve;
            });
          default:
            return Promise.reject(new Error(`unexpected request: ${path}`));
        }
      });
      const { result, rerender } = renderHook(({ kinds }) => useServedKinds('cluster-a', kinds), {
        initialProps: { kinds: [apps, rayJob] as (typeof apps)[] },
      });
      await waitFor(() => expect(apisCalls).toBe(1));
      await waitFor(() =>
        expect(request).toHaveBeenCalledWith('/apis/ray.io/v1', expect.anything(), false, true)
      );

      // Another kind arrives, and the group list now omits Ray while its read waits.
      rerender({ kinds: [apps, rayJob, jobSet] });
      await waitFor(() => expect(apisCalls).toBe(2));
      await waitFor(() => expect(kindDiscovery(result.current, jobSet).phase).toBe('missing'));
      await act(async () => {
        lateRead({ resources: [{ name: 'rayjobs', kind: 'RayJob', namespaced: true }] });
      });
      await waitFor(() => expect(result.current.loading).toBe(false));
      // A later run publishes what the cache holds, so a late read that wrote
      // into it would show now.
      rerender({ kinds: [apps, rayJob, jobSet, { ...apps, kind: 'StatefulSet' }] });
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(kindDiscovery(result.current, rayJob).phase).toBe('missing');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps asking again for a group that failed in a way that can pass', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const reads = () => request.mock.calls.filter(call => call[0] === '/apis/ray.io/v1').length;
      request.mockImplementation((path: string) => {
        switch (path) {
          case '/apis':
            return Promise.resolve({ groups: [{ versions: [{ groupVersion: 'ray.io/v1' }] }] });
          case '/apis/ray.io/v1':
            return Promise.reject(Object.assign(new Error('unavailable'), { status: 503 }));
          default:
            return Promise.reject(new Error(`unexpected request: ${path}`));
        }
      });
      const { result } = renderHook(() => useServedKinds('cluster-a', [rayJob]));
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(reads()).toBe(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(16_000);
      });
      await waitFor(() => expect(reads()).toBeGreaterThanOrEqual(2));
      expect(kindDiscovery(result.current, rayJob)).toEqual({ phase: 'failed', forbidden: false });
    } finally {
      vi.useRealTimers();
    }
  });

  // The group answered and still lacks a requested kind, so it is read again
  // after the interval. When that read fails it has to wait the interval again,
  // not be due at once and read in a loop.
  it('does not read an answered group in a loop when its own refresh fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const actEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;
    try {
      const reads = () => request.mock.calls.filter(call => call[0] === '/apis/ray.io/v1').length;
      let failing = false;
      request.mockImplementation((path: string) => {
        if (path === '/apis') {
          return Promise.resolve({ groups: [{ versions: [{ groupVersion: 'ray.io/v1' }] }] });
        }
        if (path === '/apis/ray.io/v1') {
          // A loop would otherwise run until memory is gone: after this many reads
          // the next one never answers, which ends the loop.
          if (reads() > 60) {
            return new Promise(() => {});
          }
          return failing
            ? Promise.reject(Object.assign(new Error('unavailable'), { status: 503 }))
            : Promise.resolve({
                resources: [{ name: 'rayclusters', kind: 'RayCluster', namespaced: true }],
              });
        }
        return Promise.reject(new Error(`unexpected request: ${path}`));
      });
      const { result } = renderHook(() => useServedKinds('cluster-a', [rayCluster, rayJob]));
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(reads()).toBe(1);

      // Time moves outside act in small steps, so every timer is followed by the
      // effect it triggers, as in a browser.
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      failing = true;
      await vi.advanceTimersByTimeAsync(29_000);
      const before = reads();
      for (let step = 0; step < 30; step += 1) {
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(reads() - before).toBeLessThanOrEqual(3);
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
        actEnvironment;
      vi.useRealTimers();
    }
  });
});
