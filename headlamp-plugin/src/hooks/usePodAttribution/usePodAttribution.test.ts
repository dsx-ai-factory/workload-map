// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Definition } from '../../k8s/definitions';
import type { PodAttribution, Workload, WorkloadTree } from '../../lib/karta/karta.types';
import { usePodAttribution } from './usePodAttribution';

const { request, attribute } = vi.hoisted(() => ({ request: vi.fn(), attribute: vi.fn() }));
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({ ApiProxy: { request } }));
vi.mock('../../lib/karta/kartaUtil', () => ({ attributePods: attribute }));

const definition = { karta: { metadata: { name: 'd' } } } as unknown as Definition;
const workload = { kind: 'Deployment', metadata: { name: 'w', uid: 'u1' } } as unknown as Workload;
const otherWorkload = {
  kind: 'Deployment',
  metadata: { name: 'w2', uid: 'u2' },
} as unknown as Workload;
const tree: WorkloadTree = { Status: null, Children: [] };
const result: PodAttribution = { Pods: [], Unattributed: [], Components: [], Warnings: [] };

const params = {
  cluster: 'c',
  namespace: 'ns',
  definition,
  workload,
  tree,
  enabled: true,
  intervalMs: 1000,
};

const PODS_PATH = '/api/v1/namespaces/ns/pods?limit=500';

// A request that stays open until the test lets it end.
function hold() {
  let release: (value: unknown) => void = () => undefined;
  request.mockImplementationOnce(() => new Promise(resolve => (release = resolve)));
  return (value: unknown = { items: [] }) => release(value);
}

describe('usePodAttribution', () => {
  beforeEach(() => {
    request.mockReset();
    attribute.mockReset();
    request.mockResolvedValue({ items: [] });
    attribute.mockResolvedValue(result);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads nothing while off', () => {
    const { result: hook } = renderHook(() => usePodAttribution({ ...params, enabled: false }));

    expect(hook.current.attribution).toBeNull();
    expect(hook.current.loading).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it('reads nothing for a workload that is not namespaced', () => {
    renderHook(() => usePodAttribution({ ...params, namespace: undefined }));

    expect(request).not.toHaveBeenCalled();
  });

  it('lists the pods of the namespace through the cluster and attributes them', async () => {
    const { result: hook } = renderHook(() => usePodAttribution(params));

    expect(hook.current.loading).toBe(true);
    await waitFor(() => expect(hook.current.attribution).toBe(result));
    expect(request).toHaveBeenCalledWith(
      PODS_PATH,
      expect.objectContaining({ cluster: 'c' }),
      false,
      true
    );
    expect(attribute).toHaveBeenCalledWith(definition.karta, tree, [], workload, []);
  });

  it('names the node of each pod that has one, by namespace and name', async () => {
    request.mockResolvedValue({
      items: [
        { metadata: { name: 'p1', namespace: 'ns' }, spec: { nodeName: 'n1' } },
        { metadata: { name: 'p2', namespace: 'ns' }, spec: {} },
        { metadata: { name: 'p3', namespace: 'ns' } },
      ],
    });

    const { result: hook } = renderHook(() => usePodAttribution(params));

    await waitFor(() => expect(hook.current.attribution).toBe(result));
    expect(Object.keys(hook.current.nodeNames)).toEqual(['ns/p1']);
    expect(hook.current.nodeNames['ns/p1']).toBe('n1');
  });

  it('passes on the owner reads that failed', async () => {
    request.mockImplementation(async (path: string) => {
      if (path === PODS_PATH) {
        return {
          items: [
            {
              metadata: {
                name: 'p',
                uid: 'pod',
                ownerReferences: [
                  { kind: 'ReplicaSet', uid: 'rs', apiVersion: 'apps/v1', controller: true },
                ],
              },
            },
          ],
        };
      }
      throw new Error('forbidden');
    });

    const { result: hook } = renderHook(() => usePodAttribution(params));

    await waitFor(() => expect(hook.current.attribution).toBe(result));
    expect(hook.current.warnings).toEqual([
      expect.stringContaining('ReplicaSet could not be read'),
    ]);
  });

  it('reports a failed read and keeps the page alive', async () => {
    request.mockRejectedValue(new Error('forbidden'));

    const { result: hook } = renderHook(() => usePodAttribution(params));

    await waitFor(() => expect(hook.current.error).toBe('forbidden'));
    expect(hook.current.attribution).toBeNull();
    expect(hook.current.loading).toBe(false);
  });

  it('reads again at the interval, and stops when the view goes away', async () => {
    vi.useFakeTimers();

    const { unmount } = renderHook(() => usePodAttribution(params));
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(request).toHaveBeenCalledTimes(3);

    unmount();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(request).toHaveBeenCalledTimes(3);
  });

  // The same object back means the map is not built and laid out again.
  it('returns the same result when a read finds what is already shown', async () => {
    vi.useFakeTimers();
    attribute.mockImplementation(async () => ({ ...result }));

    const { result: hook } = renderHook(() => usePodAttribution(params));
    await act(() => vi.advanceTimersByTimeAsync(0));
    const first = hook.current;
    expect(first.attribution).not.toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(1000));

    expect(request).toHaveBeenCalledTimes(2);
    expect(hook.current).toBe(first);
  });

  it('returns a new result when a read finds something else', async () => {
    vi.useFakeTimers();
    attribute.mockResolvedValueOnce(result);
    attribute.mockResolvedValue({ ...result, Warnings: ['changed'] });

    const { result: hook } = renderHook(() => usePodAttribution(params));
    await act(() => vi.advanceTimersByTimeAsync(0));
    const first = hook.current;

    await act(() => vi.advanceTimersByTimeAsync(1000));

    expect(hook.current).not.toBe(first);
    expect(hook.current.attribution?.Warnings).toEqual(['changed']);
  });

  it('says where the time of the read went', async () => {
    const { result: hook } = renderHook(() => usePodAttribution(params));

    await waitFor(() => expect(hook.current.attribution).toBe(result));

    expect(hook.current.timings).toEqual({
      podsMs: expect.any(Number),
      ownersMs: expect.any(Number),
      attributeMs: expect.any(Number),
      requests: 1,
    });
  });

  it('stops reading when the toggle goes off', async () => {
    vi.useFakeTimers();

    const { rerender } = renderHook(p => usePodAttribution(p), { initialProps: params });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(request).toHaveBeenCalledTimes(1);

    rerender({ ...params, enabled: false });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not start another read while one is still running', async () => {
    vi.useFakeTimers();
    const release = hold();

    renderHook(() => usePodAttribution(params));
    await act(() => vi.advanceTimersByTimeAsync(3500));
    expect(request).toHaveBeenCalledTimes(1);

    release();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('reads again against a new tree without cancelling the read that is running', async () => {
    const release = hold();
    const { result: hook, rerender } = renderHook(p => usePodAttribution(p), {
      initialProps: params,
    });

    const newTree: WorkloadTree = { Status: { Phases: ['Running'] }, Children: [] };
    rerender({ ...params, tree: newTree });
    expect(request).toHaveBeenCalledTimes(1);

    release();
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(hook.current.attribution).toBe(result));
    expect(attribute).toHaveBeenLastCalledWith(definition.karta, newTree, [], workload, []);
  });

  it('does not read again for a tree with the same content', async () => {
    const { result: hook, rerender } = renderHook(p => usePodAttribution(p), {
      initialProps: params,
    });
    await waitFor(() => expect(hook.current.attribution).toBe(result));

    rerender({ ...params, tree: { ...tree } });
    await Promise.resolve();

    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not show the pods of the previous workload on a new one', async () => {
    const { result: hook, rerender } = renderHook(p => usePodAttribution(p), {
      initialProps: params,
    });
    await waitFor(() => expect(hook.current.attribution).toBe(result));

    hold();
    rerender({ ...params, workload: otherWorkload });

    expect(hook.current.attribution).toBeNull();
    expect(hook.current.loading).toBe(true);
  });

  it('does not show the old pods when the toggle is turned on again', async () => {
    const { result: hook, rerender } = renderHook(p => usePodAttribution(p), {
      initialProps: params,
    });
    await waitFor(() => expect(hook.current.attribution).toBe(result));

    rerender({ ...params, enabled: false });
    await waitFor(() => expect(hook.current.attribution).toBeNull());
    hold();
    rerender({ ...params, enabled: true });

    expect(hook.current.attribution).toBeNull();
    expect(hook.current.loading).toBe(true);
  });

  it('reads the pods of the namespace it is given', async () => {
    const { result: hook } = renderHook(() =>
      usePodAttribution({ ...params, namespace: 'team-a' })
    );

    await waitFor(() => expect(hook.current.attribution).toBe(result));
    expect(request).toHaveBeenCalledWith(
      '/api/v1/namespaces/team-a/pods?limit=500',
      expect.anything(),
      false,
      true
    );
  });

  it('attributes with the definition it has now, not the one it started with', async () => {
    vi.useFakeTimers();
    const newDefinition = { karta: { metadata: { name: 'd2' } } } as unknown as Definition;

    const { rerender } = renderHook(p => usePodAttribution(p), { initialProps: params });
    await act(() => vi.advanceTimersByTimeAsync(0));
    rerender({ ...params, definition: newDefinition });
    await act(() => vi.advanceTimersByTimeAsync(1000));

    expect(attribute).toHaveBeenLastCalledWith(newDefinition.karta, tree, [], workload, []);
  });

  it('keeps the pods of the last good read when a later read fails, and drops the error on the next good one', async () => {
    vi.useFakeTimers();
    const { result: hook } = renderHook(() => usePodAttribution(params));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(hook.current.attribution).toBe(result);

    request.mockRejectedValueOnce(new Error('gone'));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(hook.current.attribution).toBe(result);
    expect(hook.current.error).toBe('gone');

    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(hook.current.attribution).toBe(result);
    expect(hook.current.error).toBeUndefined();
  });

  it('drops the result of a read that ends after the toggle went off', async () => {
    const release = hold();
    const { result: hook, rerender } = renderHook(p => usePodAttribution(p), {
      initialProps: params,
    });

    rerender({ ...params, enabled: false });
    hold();
    rerender({ ...params, enabled: true });
    release();
    await act(async () => {});

    expect(hook.current.attribution).toBeNull();
    expect(hook.current.loading).toBe(true);
  });
});
