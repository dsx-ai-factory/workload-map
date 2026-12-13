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

const { clustersRef, plans, mounts, engine } = vi.hoisted(() => ({
  clustersRef: { current: ['a'] as string[] },
  // The engine fails to load until this many attempts have been made.
  engine: { failsUntil: 0 },
  // No prototype, so a cluster named constructor or __proto__ is an ordinary key
  // here as well.
  plans: Object.create(null) as Record<string, Plan>,
  mounts: Object.create(null) as Record<string, number>,
}));

vi.mock('../useClusters/useClusters', () => ({ useClusters: () => clustersRef.current }));
vi.mock('../useKartaWasm/useKartaWasm', () => ({
  useKartaWasm: (attempt = 0) => ({
    karta: null,
    error: attempt < engine.failsUntil ? new Error('wasm load failed') : null,
    loading: false,
  }),
}));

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
  engine.failsUntil = 0;
  clustersRef.current = ['a'];
  for (const key of Object.keys(mounts)) {
    delete mounts[key];
  }
  for (const key of Object.keys(plans)) {
    delete plans[key];
  }
});

describe('useDefinitionRows', () => {
  // Cluster names come from the kubeconfig, so any string can be one.
  describe('clusters named after inherited object properties', () => {
    const names = ['constructor', 'toString', '__proto__'];
    // Through a string, which the index signature types. Written as a property,
    // TypeScript reads constructor as the built-in one.
    const setPlan = (name: string, plan: Plan) => {
      plans[name] = plan;
    };
    const mountsOf = (name: string) => mounts[name];

    it('reads each as absent until it reports, then keeps its own state', async () => {
      clustersRef.current = names;
      for (const name of names) {
        setPlan(name, { names: ['Pod'] });
      }
      const out = mount();
      await act(async () => {});

      expect(out.current.loading).toBe(false);
      expect(out.current.rows?.map(row => row.id).sort()).toEqual(
        names.map(name => `${name}/catalog/Pod`).sort()
      );
      expect([...out.current.discoveryByCluster.keys()].sort()).toEqual([...names].sort());
      expect(out.current.failures).toEqual([]);
      expect(out.current.hasKartaCRD).toBe(true);
    });

    it('waits for them instead of reading a function as their state', async () => {
      clustersRef.current = ['constructor'];
      setPlan('constructor', { silent: true });
      const out = mount();
      await act(async () => {});

      expect(out.current.loading).toBe(true);
      expect(out.current.rows).toBeNull();
      expect(out.current.discoveryByCluster.has('constructor')).toBe(false);
    });

    it('counts a retry for each, and restarts only the one that failed', async () => {
      clustersRef.current = names;
      setPlan('constructor', { names: ['Pod'], error: new Error('forbidden') });
      setPlan('toString', { names: ['Pod'] });
      setPlan('__proto__', { names: ['Pod'] });
      const out = mount();
      await act(async () => {});
      expect(out.current.failures.map(failure => failure.cluster)).toEqual(['constructor']);

      setPlan('constructor', { names: ['Pod'] });
      await act(async () => out.current.retry());
      expect(names.map(name => mountsOf(name))).toEqual([2, 1, 1]);
      expect(out.current.failures).toEqual([]);
    });
  });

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
    expect(out.current.discoveryByCluster.has('b')).toBe(false);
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

  describe('when the engine fails to load', () => {
    it('reports the engine failure', () => {
      engine.failsUntil = 1;
      plans.a = { names: ['Pod'] };

      const out = mount();

      expect(out.current.engineError?.message).toBe('wasm load failed');
    });

    // The fetchers are unmounted while the failure shows, so what they reported
    // stays in the hook, engine message included. Without a reset it surfaces as
    // a cluster failure the moment the engine error clears.
    it('forgets what the fetchers reported when the engine is loaded again', async () => {
      engine.failsUntil = 1;
      plans.a = { names: ['Pod'], error: new Error('wasm load failed') };
      const out = mount();
      await act(async () => {});
      expect(out.current.failures).toHaveLength(1);

      await act(async () => out.current.retryEngine());

      expect(out.current.engineError).toBeNull();
      expect(out.current.failures).toEqual([]);
      expect(out.current.loading).toBe(true);
      // The first-load state, not an empty list: the clusters had answered once.
      expect(out.current.rows).toBeNull();
    });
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
    expect([...out.current.discoveryByCluster.keys()]).toEqual(['a']);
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
    expect([...byCluster.keys()].sort()).toEqual(['a', 'b']);
    expect(byCluster.get('a')!.failedGroupVersions).toEqual(new Set(['x/v1']));
    expect(byCluster.get('a')!.loading).toBe(false);
    expect(byCluster.get('b')!.failedGroupVersions.size).toBe(0);
    expect(byCluster.get('b')!.loading).toBe(true);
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

  describe('lists behind the Instances column', () => {
    const deployment = { group: 'apps', version: 'v1', kind: 'Deployment' };
    const job = { group: 'batch', version: 'v1', kind: 'Job' };
    const unavailable = Object.assign(new Error('unavailable'), { status: 503 });

    it('turns a list that failed into one instances failure for its cluster', async () => {
      clustersRef.current = ['a', 'b'];
      plans.a = { names: ['Pod'] };
      plans.b = { names: ['Pod'] };
      const out = mount();
      await act(async () => {});
      expect(out.current.failures).toEqual([]);

      await act(async () => {
        out.current.reportInstancesError('a', deployment, unavailable, 'r1');
        out.current.reportInstancesError('a', job, unavailable, 'r2');
      });
      expect(out.current.failures).toHaveLength(1);
      expect(out.current.failures[0]).toMatchObject({ cluster: 'a', scope: 'instances' });
      expect(out.current.failures[0].error.message).toBe(
        'Deployment, Job could not be listed: unavailable'
      );
      expect(isForbidden(out.current.failures[0].error)).toBe(false);

      await act(async () => {
        out.current.reportInstancesError('a', deployment, null, 'r1');
        out.current.reportInstancesError('a', job, null, 'r2');
      });
      expect(out.current.failures).toEqual([]);
    });

    // The same report again, or clearing one that was never made, is not a change:
    // the failures stay the very same list, so nothing renders again for it.
    it('leaves the failures untouched when a report changes nothing', async () => {
      clustersRef.current = ['a'];
      plans.a = { names: ['Pod'] };
      const out = mount();
      await act(async () => {});

      await act(async () => out.current.reportInstancesError('a', deployment, unavailable, 'r1'));
      const reported = out.current.failures;
      expect(reported).toHaveLength(1);

      await act(async () => out.current.reportInstancesError('a', deployment, unavailable, 'r1'));
      expect(out.current.failures).toBe(reported);

      await act(async () => out.current.reportInstancesError('a', deployment, null, 'never'));
      expect(out.current.failures).toBe(reported);
    });

    it('keeps a failure until the last row that reported the same kind clears it', async () => {
      clustersRef.current = ['a'];
      plans.a = { names: ['Pod'] };
      const out = mount();
      await act(async () => {});

      await act(async () => {
        out.current.reportInstancesError('a', deployment, unavailable, 'first');
        out.current.reportInstancesError('a', deployment, unavailable, 'second');
      });
      expect(out.current.failures).toHaveLength(1);
      expect(out.current.failures[0].error.message).toBe(
        'Deployment could not be listed: unavailable'
      );

      // One of the two rows goes away, and the other still fails.
      await act(async () => out.current.reportInstancesError('a', deployment, null, 'first'));
      expect(out.current.failures).toHaveLength(1);

      await act(async () => out.current.reportInstancesError('a', deployment, null, 'second'));
      expect(out.current.failures).toEqual([]);
    });

    it('joins it to a discovery failure of the same cluster, and is no longer a refusal', async () => {
      const refused = Object.assign(new Error('forbidden'), { status: 403 });
      clustersRef.current = ['a'];
      plans.a = { names: ['Pod'], discoveryError: refused };
      const out = mount();
      await act(async () => {});
      expect(isForbidden(out.current.failures[0].error)).toBe(true);

      await act(async () => out.current.reportInstancesError('a', deployment, unavailable, 'r1'));
      expect(out.current.failures).toHaveLength(1);
      expect(out.current.failures[0].error.message).toBe(
        'forbidden; Deployment could not be listed: unavailable'
      );
      expect(isForbidden(out.current.failures[0].error)).toBe(false);
    });

    it('lets Retry reload the cluster whose list failed, and no other', async () => {
      clustersRef.current = ['a', 'b'];
      plans.a = { names: ['Pod'] };
      plans.b = { names: ['Pod'] };
      const out = mount();
      await act(async () => {});
      await act(async () => out.current.reportInstancesError('b', deployment, unavailable, 'r1'));
      expect(mounts).toMatchObject({ a: 1, b: 1 });

      await act(async () => out.current.retry());
      expect(mounts).toMatchObject({ a: 1, b: 2 });
    });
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

  it('reports a definitions error and a discovery error of the same cluster together', async () => {
    const denied = Object.assign(new Error('denied'), { status: 403 });
    clustersRef.current = ['a'];
    plans.a = { names: [], error: denied, discoveryError: new Error('apis down') };
    const out = mount();
    await act(async () => {});
    expect(out.current.failures).toEqual([
      { cluster: 'a', scope: 'definitions', error: denied },
      { cluster: 'a', scope: 'instances', error: new Error('apis down') },
    ]);
  });

  it('reports a group that did not answer beside a definitions error', async () => {
    clustersRef.current = ['a'];
    plans.a = { names: [], error: new Error('denied'), failedGroupVersions: ['x/v1'] };
    const out = mount();
    await act(async () => {});
    expect(out.current.failures.map(failure => failure.scope)).toEqual([
      'definitions',
      'instances',
    ]);
  });

  it('waits out discovery, so a cluster still discovering reports only its definitions error', async () => {
    clustersRef.current = ['a', 'b'];
    plans.a = {
      names: [],
      error: new Error('denied'),
      discoveryError: new Error('apis down'),
      discoveryLoading: true,
    };
    plans.b = { names: ['Pod'], discoveryError: new Error('apis down'), discoveryLoading: true };
    const out = mount();
    await act(async () => {});
    expect(out.current.failures).toEqual([
      { cluster: 'a', scope: 'definitions', error: new Error('denied') },
    ]);
  });

  describe('the Karta CRD read', () => {
    const fault = new Error('HTTP 503');

    it('reports a failed read of the CRD as a failure of the links, per cluster', async () => {
      clustersRef.current = ['a', 'b'];
      plans.a = { names: ['Pod'] };
      plans.b = { names: ['Pod'] };
      const out = mount();
      await act(async () => {});

      await act(async () => out.current.reportCRDError('b', fault));

      expect(out.current.failures).toEqual([{ cluster: 'b', scope: 'links', error: fault }]);
      await act(async () => out.current.reportCRDError('b', null));
      expect(out.current.failures).toEqual([]);
    });

    it('ignores a failure reported for a cluster that is not selected', async () => {
      clustersRef.current = ['a'];
      plans.a = { names: ['Pod'] };
      const out = mount();
      await act(async () => {});

      await act(async () => out.current.reportCRDError('gone', fault));

      expect(out.current.failures).toEqual([]);
    });

    it('restarts only the CRD read of a cluster whose only failure is the CRD', async () => {
      clustersRef.current = ['a', 'b'];
      plans.a = { names: ['Pod'] };
      plans.b = { names: ['Pod'] };
      const out = mount();
      await act(async () => {});
      await act(async () => out.current.reportCRDError('b', fault));

      await act(async () => out.current.retry());

      expect(out.current.crdAttempts.get('b')).toBe(1);
      expect(out.current.crdAttempts.has('a')).toBe(false);
      expect(mounts).toMatchObject({ a: 1, b: 1 });
      expect(out.current.loading).toBe(false);
      expect(out.current.rows).toHaveLength(2);
    });

    it('restarts the definitions and the CRD read of a cluster where both failed', async () => {
      clustersRef.current = ['a'];
      plans.a = { names: ['Pod'], error: new Error('503') };
      const out = mount();
      await act(async () => {});
      await act(async () => out.current.reportCRDError('a', fault));
      expect(out.current.failures.map(failure => failure.scope)).toEqual(['definitions', 'links']);

      plans.a = { names: ['Pod'] };
      await act(async () => out.current.retry());

      expect(mounts).toMatchObject({ a: 2 });
      expect(out.current.crdAttempts.get('a')).toBe(1);
    });

    it('leaves the CRD read of a healthy cluster alone when another one is retried', async () => {
      clustersRef.current = ['a', 'b'];
      plans.a = { names: ['Pod'] };
      plans.b = { names: ['Pod'], error: new Error('503') };
      const out = mount();
      await act(async () => {});

      await act(async () => out.current.retry());

      expect(out.current.crdAttempts.size).toBe(0);
    });

    it('reports failed access checks as a failure of the links, and retry asks them again', async () => {
      clustersRef.current = ['a'];
      plans.a = { names: ['Pod'] };
      const out = mount();
      await act(async () => {});
      await act(async () => out.current.reportAccessError('a', fault));
      expect(out.current.failures).toEqual([{ cluster: 'a', scope: 'links', error: fault }]);

      await act(async () => out.current.retry());

      expect(out.current.crdAttempts.get('a')).toBe(1);
      await act(async () => out.current.reportAccessError('a', null));
      expect(out.current.failures).toEqual([]);
    });
  });
});
