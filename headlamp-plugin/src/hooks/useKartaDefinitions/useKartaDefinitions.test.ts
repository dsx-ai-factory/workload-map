// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useListMock, listCatalog, useKartaConfig } = vi.hoisted(() => ({
  useListMock: vi.fn(),
  listCatalog: vi.fn(),
  useKartaConfig: vi.fn(),
}));
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { crd: { makeCustomResourceClass: vi.fn(() => ({ useList: useListMock })) } },
}));
vi.mock('../../lib/karta/kartaUtil', () => ({ listCatalog }));
vi.mock('../../config', () => ({ useKartaConfig }));

import type { Karta } from '../../lib/karta/karta.types';
import { useKartaDefinitions } from './useKartaDefinitions';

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

beforeEach(() => useKartaConfig.mockReturnValue(undefined));

describe('useKartaDefinitions', () => {
  it('reacts to the saved experimental setting for catalog and cluster definitions', async () => {
    const catalogDeployment = karta('catalog-deployment', deploymentGVK, true);
    const clusterJob = karta('cluster-job', jobGVK, true);
    listCatalog.mockResolvedValue([catalogDeployment]);
    useListMock.mockReturnValue([[{ jsonData: clusterJob }], null]);

    const { result, rerender } = renderHook(() => useKartaDefinitions('cluster-a'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.definitions).toEqual([]);

    useKartaConfig.mockReturnValue({ enableExperimental: true });
    rerender();
    expect(result.current.definitions).toEqual([
      { karta: catalogDeployment, origin: 'catalog', rootKind: deploymentGVK },
      { karta: clusterJob, origin: 'cluster', rootKind: jobGVK },
    ]);

    useKartaConfig.mockReturnValue({ enableExperimental: false });
    rerender();
    expect(result.current.definitions).toEqual([]);
  });

  // Without this, useList() reads every selected cluster at once, and two
  // clusters each defining Deployment would merge into a single entry.
  it('lists the Karta CRs of the given cluster only', async () => {
    listCatalog.mockResolvedValue([]);
    useListMock.mockReturnValue([[], null]);

    renderHook(() => useKartaDefinitions('cluster-a'));

    expect(useListMock).toHaveBeenCalledWith({ cluster: 'cluster-a' });
  });

  it('falls back to catalog-only definitions when the CRD is missing (404)', async () => {
    const catalogDeployment = karta('catalog-deployment', deploymentGVK);
    listCatalog.mockResolvedValue([catalogDeployment]);
    useListMock.mockReturnValue([null, { status: 404 }]);

    const { result } = renderHook(() => useKartaDefinitions('cluster-a'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.crdMissing).toBe(true);
    expect(result.current.installed).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.definitions).toEqual([
      { karta: catalogDeployment, origin: 'catalog', rootKind: deploymentGVK },
    ]);
  });

  // The catalog alone describes workloads, and cluster CRs only refine it, so
  // a pending cluster list is reported separately rather than holding back
  // what is already usable. An unreachable cluster held the table at a spinner
  // for 7.3s this way, with the catalog ready at 95ms.
  it('serves the catalog while the cluster list is still pending', async () => {
    const catalogDeployment = karta('catalog-deployment', deploymentGVK);
    listCatalog.mockResolvedValue([catalogDeployment]);
    useListMock.mockReturnValue([null, null]);

    const { result } = renderHook(() => useKartaDefinitions('cluster-a'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.definitions).toEqual([
      { karta: catalogDeployment, origin: 'catalog', rootKind: deploymentGVK },
    ]);
    // Still unknown whether Karta is installed, which the pending list decides.
    expect(result.current.installed).toBe(false);
    expect(result.current.crdMissing).toBe(false);
  });

  it('reports installed=true and merges cluster CRs when the list succeeds', async () => {
    const catalogDeployment = karta('catalog-deployment', deploymentGVK);
    const clusterDeployment = karta('cluster-deployment', deploymentGVK);
    listCatalog.mockResolvedValue([catalogDeployment]);
    useListMock.mockReturnValue([[{ jsonData: clusterDeployment }], null]);

    const { result } = renderHook(() => useKartaDefinitions('cluster-a'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.installed).toBe(true);
    expect(result.current.crdMissing).toBe(false);
    expect(result.current.definitions).toEqual([
      { karta: clusterDeployment, origin: 'cluster', rootKind: deploymentGVK },
    ]);
  });

  it('keeps the cluster definitions when a refresh fails with a 5xx', async () => {
    const catalogDeployment = karta('catalog-deployment', deploymentGVK);
    const clusterDeployment = karta('cluster-deployment', deploymentGVK);
    listCatalog.mockResolvedValue([catalogDeployment]);
    // useList serves the last successful list alongside the refresh error.
    useListMock.mockReturnValue([[{ jsonData: clusterDeployment }], { status: 503 }]);

    const { result } = renderHook(() => useKartaDefinitions('cluster-a'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    // The CRs were not deleted, so the workload must not fall back to the
    // catalog definition while the API is briefly unavailable.
    expect(result.current.definitions).toEqual([
      { karta: clusterDeployment, origin: 'cluster', rootKind: deploymentGVK },
    ]);
    expect(result.current.error).toEqual({ status: 503 });
  });

  it('keeps the cluster definitions when the refresh fails with no status at all', async () => {
    const catalogDeployment = karta('catalog-deployment', deploymentGVK);
    const clusterDeployment = karta('cluster-deployment', deploymentGVK);
    listCatalog.mockResolvedValue([catalogDeployment]);
    // A dropped connection rejects with a plain Error, so there is no status
    // to classify the failure by.
    useListMock.mockReturnValue([[{ jsonData: clusterDeployment }], new Error('Failed to fetch')]);

    const { result } = renderHook(() => useKartaDefinitions('cluster-a'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.definitions).toEqual([
      { karta: clusterDeployment, origin: 'cluster', rootKind: deploymentGVK },
    ]);
    expect(result.current.installed).toBe(true);
  });

  it('drops the cluster definitions when the CRD is gone, rather than serving stale ones', async () => {
    const catalogDeployment = karta('catalog-deployment', deploymentGVK);
    const clusterDeployment = karta('cluster-deployment', deploymentGVK);
    listCatalog.mockResolvedValue([catalogDeployment]);
    useListMock.mockReturnValue([[{ jsonData: clusterDeployment }], { status: 404 }]);

    const { result } = renderHook(() => useKartaDefinitions('cluster-a'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.crdMissing).toBe(true);
    // The stale list is still served, but it no longer proves the CRD is there.
    expect(result.current.installed).toBe(false);
    expect(result.current.definitions).toEqual([
      { karta: catalogDeployment, origin: 'catalog', rootKind: deploymentGVK },
    ]);
  });

  it('surfaces a non-404 list error instead of silently swallowing it', async () => {
    listCatalog.mockResolvedValue([]);
    useListMock.mockReturnValue([null, { status: 403, message: 'forbidden' }]);

    const { result } = renderHook(() => useKartaDefinitions('cluster-a'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.crdMissing).toBe(false);
    expect(result.current.error).toEqual({ status: 403, message: 'forbidden' });
  });

  it('surfaces a catalog loading error', async () => {
    listCatalog.mockRejectedValue(new Error('wasm not loaded'));
    useListMock.mockReturnValue([[], null]);

    const { result } = renderHook(() => useKartaDefinitions('cluster-a'));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error?.message).toBe('wasm not loaded');
    expect(result.current.definitions).toEqual([]);
  });

  describe('statusPending', () => {
    it('is true while the cluster list has neither answered nor failed', async () => {
      listCatalog.mockResolvedValue([]);
      useListMock.mockReturnValue([null, null]);

      const { result } = renderHook(() => useKartaDefinitions('cluster-a'));
      await waitFor(() => expect(result.current.loading).toBe(false));

      expect(result.current.statusPending).toBe(true);
    });

    it('ends with the list', async () => {
      listCatalog.mockResolvedValue([]);
      useListMock.mockReturnValue([[], null]);

      const { result } = renderHook(() => useKartaDefinitions('cluster-a'));
      await waitFor(() => expect(result.current.loading).toBe(false));

      expect(result.current.statusPending).toBe(false);
    });

    it.each([
      ['a missing CRD', { status: 404 }],
      ['a denied read', { status: 403, message: 'forbidden' }],
    ])('ends with %s', async (_case, listError) => {
      listCatalog.mockResolvedValue([]);
      useListMock.mockReturnValue([null, listError]);

      const { result } = renderHook(() => useKartaDefinitions('cluster-a'));
      await waitFor(() => expect(result.current.loading).toBe(false));

      expect(result.current.statusPending).toBe(false);
    });

    // The shared error says nothing about the cluster read, so a consumer that
    // read it as the end of the wait would stop too early.
    it('stays true when only the catalog failed', async () => {
      listCatalog.mockRejectedValue(new Error('catalog unreadable'));
      useListMock.mockReturnValue([null, null]);

      const { result } = renderHook(() => useKartaDefinitions('cluster-a'));
      await waitFor(() => expect(result.current.error?.message).toBe('catalog unreadable'));

      expect(result.current.statusPending).toBe(true);
    });
  });

  it('reads the catalog again and clears its error when the attempt changes', async () => {
    listCatalog.mockReset();
    listCatalog
      .mockRejectedValueOnce(new Error('engine failed'))
      .mockResolvedValue([karta('catalog-deployment', deploymentGVK)]);
    useListMock.mockReturnValue([[], null]);

    const { result, rerender } = renderHook(
      ({ attempt }) => useKartaDefinitions('cluster-a', attempt),
      { initialProps: { attempt: 0 } }
    );
    await waitFor(() => expect(result.current.error?.message).toBe('engine failed'));

    rerender({ attempt: 0 });
    expect(listCatalog).toHaveBeenCalledTimes(1);

    rerender({ attempt: 1 });
    // Nothing was read, so reporting it loaded would show every definition as
    // missing until the catalog lands.
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.error).toBeNull());
    expect(result.current.loading).toBe(false);
    expect(listCatalog).toHaveBeenCalledTimes(2);
    expect(result.current.definitions).toHaveLength(1);
  });

  it('keeps reporting the catalog as loaded while a read catalog is read again', async () => {
    listCatalog.mockReset();
    listCatalog.mockResolvedValue([karta('catalog-deployment', deploymentGVK)]);
    useListMock.mockReturnValue([[], null]);

    const { result, rerender } = renderHook(
      ({ attempt }) => useKartaDefinitions('cluster-a', attempt),
      { initialProps: { attempt: 0 } }
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    rerender({ attempt: 1 });

    // The rows already shown stay while the catalog is read again.
    expect(result.current.loading).toBe(false);
    expect(result.current.definitions).toHaveLength(1);
  });
});
