// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({ ApiProxy: { request } }));

import { clusterRequest, discoveryPath } from './clusterRequest';

describe('discoveryPath', () => {
  it.each([
    ['v1', '/api/v1'],
    ['apps/v1', '/apis/apps/v1'],
    ['leaderworkerset.x-k8s.io/v1', '/apis/leaderworkerset.x-k8s.io/v1'],
  ])('puts %s at %s', (groupVersion, path) => {
    expect(discoveryPath(groupVersion)).toBe(path);
  });
});

describe('clusterRequest', () => {
  beforeEach(() => {
    request.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks the cluster by name, with a timeout and an abort signal', async () => {
    request.mockResolvedValue({ ok: true });

    await expect(clusterRequest('/api/v1/pods', 'prod')).resolves.toEqual({ ok: true });

    expect(request).toHaveBeenCalledWith(
      '/api/v1/pods',
      { cluster: 'prod', timeout: 15000, signal: expect.any(AbortSignal) },
      false,
      true
    );
  });

  it('rejects with status 408 and aborts the request when it never settles', async () => {
    vi.useFakeTimers();
    request.mockImplementation(() => new Promise(() => undefined));

    const pending = clusterRequest('/x', 'c');
    const assertion = expect(pending).rejects.toMatchObject({ status: 408 });
    await vi.advanceTimersByTimeAsync(15000);

    await assertion;
    expect(request.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it('does not reject before the deadline', async () => {
    vi.useFakeTimers();
    request.mockImplementation(() => new Promise(() => undefined));
    const settled = vi.fn();

    clusterRequest('/x', 'c').then(settled, settled);
    await vi.advanceTimersByTimeAsync(14999);

    expect(settled).not.toHaveBeenCalled();
    // Let the pending deadline end, so the test leaves no rejection behind.
    await vi.advanceTimersByTimeAsync(1);
  });

  it('leaves no timer behind once the request has settled', async () => {
    vi.useFakeTimers();
    request.mockResolvedValue({});

    await clusterRequest('/x', 'c');

    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes on the error of a request that fails', async () => {
    request.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));

    await expect(clusterRequest('/x', 'c')).rejects.toMatchObject({ status: 403 });
  });
});
