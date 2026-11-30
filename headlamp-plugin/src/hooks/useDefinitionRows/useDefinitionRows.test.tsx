// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Plan {
  names?: string[];
  loading?: boolean;
  statusPending?: boolean;
  discoveryError?: Error | null;
  discoveryLoading?: boolean;
  failedGroupVersions?: string[];
  groupVersionErrors?: [string, unknown][];
  crdMissing?: boolean;
  error?: Error | null;
  // Never reports, like a fetcher whose hooks have not answered yet.
  silent?: boolean;
}

const { clustersRef, plans, mounts } = vi.hoisted(() => ({
  clustersRef: { current: ['a'] as string[] },
  plans: {} as Record<string, Plan>,
  mounts: {} as Record<string, number>,
}));

vi.mock('../useClusters/useClusters', () => ({ useClusters: () => clustersRef.current }));

// Stands in for one cluster's definitions and discovery, which the fetcher
// owns. Each test declares what a cluster reports.
vi.mock('./DefinitionsFetcher', () => ({
  DefinitionsFetcher: ({ cluster, onState }: any) => {
    const plan = plans[cluster] ?? {};
    useEffect(() => {
      mounts[cluster] = (mounts[cluster] ?? 0) + 1;
    }, [cluster]);
    useEffect(() => {
      if (plan.silent) {
        return;
      }
      onState(cluster, {
        definitions: (plan.names ?? []).map(name => ({
          origin: 'catalog',
          status: 'active',
          karta: {
            apiVersion: 'run.ai/v1alpha1',
            kind: 'Karta',
            metadata: { name },
            spec: {
              structureDefinition: {
                rootComponent: { name, kind: { group: '', version: 'v1', kind: name } },
              },
            },
          },
        })),
        crdMissing: !!plan.crdMissing,
        loading: !!plan.loading,
        statusPending: !!plan.statusPending,
        error: plan.error ?? null,
        discovery: {
          served: new Map(),
          failedGroupVersions: new Set(plan.failedGroupVersions ?? []),
          groupVersionErrors: new Map(plan.groupVersionErrors ?? []),
          loading: !!plan.discoveryLoading,
          error: plan.discoveryError ?? null,
        },
      });
    }, [cluster, onState]);
    return null;
  },
}));

import { isForbidden } from '../../lib/karta/isForbidden';
import { useDefinitionRows, type UseDefinitionRowsResult } from './useDefinitionRows';

function mount() {
  const out: { current?: UseDefinitionRowsResult } = {};
  function Probe() {
    out.current = useDefinitionRows();
    return <>{out.current.fetchers}</>;
  }
  const { unmount, rerender } = render(<Probe />);
  return Object.assign(out as { current: UseDefinitionRowsResult }, {
    unmount,
    rerender: () => rerender(<Probe />),
  });
}

beforeEach(() => {
  clustersRef.current = ['a'];
  for (const key of Object.keys(mounts)) {
    delete mounts[key];
  }
  for (const key of Object.keys(plans)) {
    delete plans[key];
  }
});

describe('useDefinitionRows', () => {
  it('has no rows until every cluster has answered', async () => {
    clustersRef.current = ['a', 'b'];
    plans.a = { names: ['Pod'] };
    plans.b = { loading: true };
    const out = mount();
    await act(async () => {});
    expect(out.current.rows).toBeNull();
    expect(out.current.loading).toBe(true);
  });

  it('keeps one row per definition per cluster', async () => {
    clustersRef.current = ['a', 'b'];
    plans.a = { names: ['Pod', 'Job'] };
    plans.b = { names: ['Pod'] };
    const out = mount();
    await act(async () => {});
    expect(out.current.rows?.map(row => row.id).sort()).toEqual([
      'a/catalog/Job',
      'a/catalog/Pod',
      'b/catalog/Pod',
    ]);
  });

  it('hides Origin only when no cluster has the CRD', async () => {
    clustersRef.current = ['a', 'b'];
    plans.a = { names: ['Pod'], crdMissing: true };
    plans.b = { names: ['Pod'], crdMissing: false };
    const mixed = mount();
    await act(async () => {});
    expect(mixed.current.hasKartaCRD).toBe(true);
    mixed.unmount();

    plans.b = { names: ['Pod'], crdMissing: true };
    const none = mount();
    await act(async () => {});
    expect(none.current.hasKartaCRD).toBe(false);
  });

  it('keeps Origin while a cluster has not reported, so the columns do not pop out and in', async () => {
    clustersRef.current = ['a', 'b'];
    plans.a = { names: ['Pod'], crdMissing: true };
    plans.b = { silent: true };
    const out = mount();
    await act(async () => {});
    expect(out.current.hasKartaCRD).toBe(true);
  });

  it('keeps Origin when no cluster is selected', async () => {
    clustersRef.current = [];
    const out = mount();
    await act(async () => {});
    expect(out.current.hasKartaCRD).toBe(true);
  });

  it('forgets a cluster that was deselected, so selecting it again starts from loading', async () => {
    clustersRef.current = ['a', 'b'];
    plans.a = { names: ['Pod'] };
    plans.b = { names: ['Pod'] };
    const out = mount();
    await act(async () => {});
    expect(out.current.rows).toHaveLength(2);

    clustersRef.current = ['a'];
    out.rerender();
    await act(async () => {});
    expect(out.current.rows).toHaveLength(1);

    // Cluster b is back, and its new fetcher has not reported yet.
    plans.b = { silent: true };
    clustersRef.current = ['a', 'b'];
    out.rerender();
    await act(async () => {});
    expect(out.current.loading).toBe(true);
    expect(out.current.rows?.map(row => row.id)).toEqual(['a/catalog/Pod']);
    expect(out.current.discoveryByCluster.b).toBeUndefined();
  });

  it('reports every cluster that failed, even when it still has rows', async () => {
    clustersRef.current = ['a', 'b', 'c'];
    plans.a = { names: [], error: new Error('engine failed') };
    plans.b = { names: ['Pod'], error: new Error('forbidden') };
    plans.c = { names: ['Pod'] };
    const out = mount();
    await act(async () => {});
    expect(out.current.failures.map(failure => failure.cluster)).toEqual(['a', 'b']);
    expect(out.current.rows).toHaveLength(2);
  });

  it('marks rows pending until the cluster list has answered', async () => {
    clustersRef.current = ['a'];
    plans.a = { names: ['Pod'], statusPending: true };
    const out = mount();
    await act(async () => {});
    expect(out.current.rows?.map(row => row.status)).toEqual(['pending']);
  });

  it('restarts only the failed cluster fetchers on retry', async () => {
    clustersRef.current = ['a', 'b'];
    plans.a = { names: ['Pod'] };
    plans.b = { names: ['Pod'], error: new Error('forbidden') };
    const out = mount();
    await act(async () => {});
    expect(mounts).toMatchObject({ a: 1, b: 1 });

    plans.b = { names: ['Pod'] };
    await act(async () => out.current!.retry());
    expect(mounts).toMatchObject({ a: 1, b: 2 });
    expect(out.current!.failures).toEqual([]);
    expect(out.current!.rows).toHaveLength(2);
  });

  it('keeps the rows of a healthy cluster while a failed one reloads', async () => {
    clustersRef.current = ['a', 'b'];
    plans.a = { names: ['Pod'] };
    plans.b = { names: ['Pod'], error: new Error('forbidden') };
    const out = mount();
    await act(async () => {});
    expect(out.current.rows).toHaveLength(2);
    expect(out.current.failures).toHaveLength(1);

    // The remounted fetcher has not answered yet.
    plans.b = { silent: true };
    await act(async () => out.current.retry());
    expect(out.current.loading).toBe(true);
    expect(out.current.rows?.map(row => row.id)).toEqual(['a/catalog/Pod']);
    expect(out.current.failures).toEqual([]);
    expect(Object.keys(out.current.discoveryByCluster)).toEqual(['a']);
  });

  it('restarts every cluster when nothing failed', async () => {
    clustersRef.current = ['a', 'b'];
    plans.a = { names: ['Pod'] };
    plans.b = { names: ['Pod'] };
    const out = mount();
    await act(async () => {});
    await act(async () => out.current!.retry());
    expect(mounts).toMatchObject({ a: 2, b: 2 });
  });

  it('hands each cluster its own discovery, and none for a cluster that has not reported', async () => {
    clustersRef.current = ['a', 'b', 'c'];
    plans.a = { names: ['Pod'], failedGroupVersions: ['x/v1'] };
    plans.b = { names: ['Pod'], discoveryLoading: true };
    plans.c = { silent: true };
    const out = mount();
    await act(async () => {});

    const byCluster = out.current.discoveryByCluster;
    expect(Object.keys(byCluster).sort()).toEqual(['a', 'b']);
    expect(byCluster.a.failedGroupVersions).toEqual(new Set(['x/v1']));
    expect(byCluster.a.loading).toBe(false);
    expect(byCluster.b.failedGroupVersions.size).toBe(0);
    expect(byCluster.b.loading).toBe(true);
  });

  it('reports a discovery failure on its own, since the definitions loaded fine', async () => {
    clustersRef.current = ['a'];
    plans.a = { names: ['Pod'], discoveryError: new Error('apis down') };
    const out = mount();
    await act(async () => {});
    expect(out.current.failures).toEqual([
      { cluster: 'a', scope: 'instances', error: new Error('apis down') },
    ]);
  });

  it('reports group versions that did not answer', async () => {
    clustersRef.current = ['a'];
    plans.a = { names: ['Pod'], failedGroupVersions: ['x/v1', 'y/v2'] };
    const out = mount();
    await act(async () => {});
    expect(out.current.failures).toHaveLength(1);
    expect(out.current.failures[0]).toMatchObject({ cluster: 'a', scope: 'instances' });
    expect(out.current.failures[0].error.message).toBe('x/v1, y/v2 did not answer');
    expect(isForbidden(out.current.failures[0].error)).toBe(false);
  });

  it('treats group versions as forbidden only when every one of them refused', async () => {
    const refused = Object.assign(new Error('forbidden'), { status: 403 });
    const broken = Object.assign(new Error('bad gateway'), { status: 502 });
    clustersRef.current = ['a', 'b'];
    plans.a = {
      names: ['Pod'],
      failedGroupVersions: ['x/v1', 'y/v2'],
      groupVersionErrors: [
        ['x/v1', refused],
        ['y/v2', refused],
      ],
    };
    plans.b = {
      names: ['Pod'],
      failedGroupVersions: ['x/v1', 'y/v2'],
      groupVersionErrors: [
        ['x/v1', refused],
        ['y/v2', broken],
      ],
    };
    const out = mount();
    await act(async () => {});
    const byCluster = Object.fromEntries(out.current.failures.map(f => [f.cluster, f.error]));
    expect(isForbidden(byCluster.a)).toBe(true);
    expect(isForbidden(byCluster.b)).toBe(false);
  });

  it('keeps the definitions error when discovery failed too, and waits out discovery', async () => {
    clustersRef.current = ['a', 'b'];
    plans.a = { names: [], error: new Error('denied'), discoveryError: new Error('apis down') };
    plans.b = { names: ['Pod'], discoveryError: new Error('apis down'), discoveryLoading: true };
    const out = mount();
    await act(async () => {});
    expect(out.current.failures).toEqual([
      { cluster: 'a', scope: 'definitions', error: new Error('denied') },
    ]);
  });
});
