// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, render, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface ClusterPlan {
  loading?: boolean;
  error?: Error | null;
  warning?: Error | null;
  kinds?: string[];
  failing?: string[];
  // Kinds that report rows and an error together, as a list does when one
  // namespace is readable and another is forbidden.
  partial?: string[];
  // Kinds whose list failed and then recovered.
  recovered?: string[];
  pending?: string[];
  discoveryFailures?: Record<string, Error>;
  notReadyByKind?: Record<string, string>;
}

const { useKartaWasm, clustersRef, currentRef, namespacesRef, plans } = vi.hoisted(() => ({
  useKartaWasm: vi.fn(),
  clustersRef: { current: ['cluster-a'] as string[] },
  currentRef: { current: 'cluster-a' as string | null },
  namespacesRef: { current: undefined as string[] | undefined },
  plans: {} as Record<string, ClusterPlan>,
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: {
    useSelectedClusters: () => clustersRef.current,
    useCluster: () => currentRef.current,
  },
}));
vi.mock('../useKartaWasm/useKartaWasm', () => ({ useKartaWasm }));
// Reads Headlamp's redux store, which these tests do not set up.
vi.mock('../useSelectedNamespaces/useSelectedNamespaces', () => ({
  useSelectedNamespaces: () => namespacesRef.current,
}));

// Stands in for one cluster's definitions and discovery, which ClusterFetcher
// owns and its own tests cover. Each test declares what a cluster reports.
vi.mock('./ClusterFetcher/ClusterFetcher', () => ({
  ClusterFetcher: ({ cluster, namespaces, onRows, onError, onState }: any) => {
    const selection = (namespaces ?? []).join(',');
    useEffect(() => {
      const plan = plans[cluster] ?? {};
      const kinds = plan.kinds ?? [];
      onState(cluster, {
        loading: plan.loading ?? false,
        error: plan.error ?? null,
        warning: plan.warning ?? null,
        expectedKinds: kinds,
        discoveryFailures: plan.discoveryFailures ?? {},
        notReadyByKind: plan.notReadyByKind,
      });
      for (const kind of kinds) {
        if (plan.failing?.includes(kind)) {
          onError(cluster, kind, new Error(`${kind} failed to list`));
        } else if (plan.partial?.includes(kind)) {
          onRows(cluster, kind, [{ id: `${cluster}/${kind}`, name: kind }]);
          onError(cluster, kind, new Error(`${kind} forbidden in team-b`));
        } else if (plan.recovered?.includes(kind)) {
          onError(cluster, kind, new Error(`${kind} failed to list`));
          onError(cluster, kind, null);
          onRows(cluster, kind, [{ id: `${cluster}/${kind}`, name: kind }]);
        } else if (!plan.pending?.includes(kind)) {
          onRows(cluster, kind, [{ id: `${cluster}/${kind}`, name: kind }]);
        }
      }
      // Re-reports when the selection changes, as the real one does.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selection]);
    return null;
  },
}));

import type { UseWorkloadRowsResult } from './useWorkloadRows';
import { useWorkloadRows } from './useWorkloadRows';

function failureMessage(result: UseWorkloadRowsResult | undefined, key: string) {
  return result?.kindFailures.find(failure => failure.key === key)?.message;
}

function Harness({ onResult }: { onResult: (result: UseWorkloadRowsResult) => void }) {
  const result = useWorkloadRows();
  onResult(result);
  return <>{result.fetchers}</>;
}

function renderHarness() {
  let latest: UseWorkloadRowsResult | undefined;
  const { rerender } = render(<Harness onResult={r => (latest = r)} />);
  return {
    get current() {
      return latest!;
    },
    rerender: () => rerender(<Harness onResult={r => (latest = r)} />),
  };
}

beforeEach(() => {
  clustersRef.current = ['cluster-a'];
  currentRef.current = 'cluster-a';
  namespacesRef.current = undefined;
  for (const key of Object.keys(plans)) {
    delete plans[key];
  }
  useKartaWasm.mockReturnValue({ karta: {}, loading: false, error: null });
});

describe('useWorkloadRows', () => {
  it('reports loading while the engine is still loading', () => {
    useKartaWasm.mockReturnValue({ karta: null, loading: true, error: null });
    plans['cluster-a'] = { kinds: [] };

    const harness = renderHarness();

    expect(harness.current.loading).toBe(true);
    expect(harness.current.rows).toBeNull();
  });

  it('aggregates rows from every selected cluster', async () => {
    clustersRef.current = ['cluster-a', 'cluster-b'];
    plans['cluster-a'] = { kinds: ['deployment'] };
    plans['cluster-b'] = { kinds: ['deployment', 'pytorchjob'] };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.rows).toHaveLength(3));
    expect(harness.current.rows).toEqual(
      expect.arrayContaining([
        { id: 'cluster-a/deployment', name: 'deployment' },
        { id: 'cluster-b/deployment', name: 'deployment' },
        { id: 'cluster-b/pytorchjob', name: 'pytorchjob' },
      ])
    );
    expect(harness.current.error).toBeNull();
  });

  // The same definition name serves every cluster, so rows must not be read
  // across them.
  it('keeps same-named kinds on different clusters apart', async () => {
    clustersRef.current = ['cluster-a', 'cluster-b'];
    plans['cluster-a'] = { kinds: ['deployment'] };
    plans['cluster-b'] = { kinds: ['deployment'] };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.rows).toHaveLength(2));
    expect(new Set(harness.current.rows?.map(row => row.id)).size).toBe(2);
  });

  it('stays loading until every cluster has reported', async () => {
    clustersRef.current = ['cluster-a', 'cluster-b'];
    plans['cluster-a'] = { kinds: ['deployment'] };
    plans['cluster-b'] = { kinds: ['slow'], pending: ['slow'] };

    const harness = renderHarness();

    // cluster-a is done, but cluster-b's kind never reports.
    expect(harness.current.loading).toBe(true);
    expect(harness.current.rows).toBeNull();
  });

  it('stays loading while a cluster is still resolving its definitions', () => {
    clustersRef.current = ['cluster-a', 'cluster-b'];
    plans['cluster-a'] = { kinds: ['deployment'] };
    plans['cluster-b'] = { loading: true, kinds: [] };

    const harness = renderHarness();

    expect(harness.current.loading).toBe(true);
  });

  // One cluster being unreachable must not hide the clusters that answered.
  it('reports a failing cluster beside the results of the others', async () => {
    clustersRef.current = ['cluster-a', 'cluster-b'];
    plans['cluster-a'] = { kinds: ['deployment'] };
    plans['cluster-b'] = { kinds: [], error: new Error('cluster-b unreachable') };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.loading).toBe(false));
    expect(harness.current.rows).toEqual([{ id: 'cluster-a/deployment', name: 'deployment' }]);
    expect(harness.current.error).toBeNull();
    expect(harness.current.errorsByCluster['cluster-b']?.message).toBe('cluster-b unreachable');
  });

  it('is fatal only when every cluster failed', async () => {
    clustersRef.current = ['cluster-a', 'cluster-b'];
    plans['cluster-a'] = { kinds: [], error: new Error('cluster-a unreachable') };
    plans['cluster-b'] = { kinds: [], error: new Error('cluster-b unreachable') };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.loading).toBe(false));
    expect(harness.current.error?.message).toBe('cluster-a unreachable');
  });

  const rayJob = 'ray.io/v1, Kind=RayJob';
  const pod = '/v1, Kind=Pod';

  it('reports a failed kind with its cluster, name and group kept apart', async () => {
    plans['cluster-a'] = { kinds: [rayJob, pod], failing: [rayJob, pod] };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.kindFailures).toHaveLength(2));
    expect(harness.current.kindFailures).toEqual([
      {
        key: `cluster-a\u0000${rayJob}`,
        cluster: 'cluster-a',
        kind: 'RayJob',
        apiVersion: 'ray.io/v1',
        message: `${rayJob} failed to list`,
        notReadyReason: undefined,
      },
      {
        key: `cluster-a\u0000${pod}`,
        cluster: 'cluster-a',
        kind: 'Pod',
        apiVersion: 'v1',
        message: `${pod} failed to list`,
        notReadyReason: undefined,
      },
    ]);
  });

  // Kind keys that do not parse still show, under the key itself.
  it('falls back to the raw key when a kind key does not parse', async () => {
    plans['cluster-a'] = { kinds: ['broken'], failing: ['broken'] };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.kindFailures).toHaveLength(1));
    expect(harness.current.kindFailures[0]).toMatchObject({ kind: 'broken', apiVersion: '' });
  });

  it('attaches the not-ready reason of a kind under its own cluster only', async () => {
    clustersRef.current = ['cluster-a', 'cluster-b'];
    plans['cluster-a'] = {
      kinds: [rayJob],
      failing: [rayJob],
      notReadyByKind: { [rayJob]: 'InvalidSpec' },
    };
    plans['cluster-b'] = { kinds: [rayJob], failing: [rayJob], notReadyByKind: {} };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.kindFailures).toHaveLength(2));
    const reasons = Object.fromEntries(
      harness.current.kindFailures.map(item => [item.cluster, item.notReadyReason])
    );
    expect(reasons).toEqual({ 'cluster-a': 'InvalidSpec', 'cluster-b': undefined });
  });

  it('reports a kind whose discovery failed beside the ones that failed to list', async () => {
    plans['cluster-a'] = {
      kinds: [],
      discoveryFailures: { [rayJob]: new Error('discovery failed for ray.io/v1') },
    };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.kindFailures).toHaveLength(1));
    expect(harness.current.kindFailures[0]).toMatchObject({
      kind: 'RayJob',
      message: 'discovery failed for ray.io/v1',
    });
  });

  // errorsByCluster already says why those kinds are missing.
  it('leaves out the kinds under a cluster that produced nothing', async () => {
    clustersRef.current = ['cluster-a', 'cluster-b'];
    plans['cluster-a'] = { kinds: [rayJob], failing: [rayJob], error: new Error('unreachable') };
    plans['cluster-b'] = { kinds: [rayJob], failing: [rayJob] };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.kindFailures).toHaveLength(1));
    expect(harness.current.kindFailures[0].cluster).toBe('cluster-b');
  });

  // Cluster names are kubeconfig contexts, and an EKS ARN holds a slash.
  it('keeps one cluster apart from another whose name extends it past a slash', async () => {
    clustersRef.current = ['a', 'a/b'];
    plans['a'] = { kinds: [rayJob], failing: [rayJob], error: new Error('unreachable') };
    plans['a/b'] = { kinds: [rayJob], failing: [rayJob] };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.kindFailures).toHaveLength(1));
    expect(harness.current.kindFailures[0].cluster).toBe('a/b');
    expect(harness.current.errorsByCluster).toHaveProperty('a');
  });

  it('gives failures of colliding-looking clusters distinct keys', async () => {
    clustersRef.current = ['a', 'a/b'];
    plans['a'] = { kinds: ['b/v1, Kind=X'], failing: ['b/v1, Kind=X'] };
    plans['a/b'] = { kinds: ['v1, Kind=X'], failing: ['v1, Kind=X'] };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.kindFailures).toHaveLength(2));
    const keys = harness.current.kindFailures.map(failure => failure.key);
    expect(new Set(keys).size).toBe(2);
  });

  it('keeps the rows of a cluster when another whose name it extends reports', async () => {
    clustersRef.current = ['a', 'a/b'];
    plans['a'] = { kinds: [rayJob] };
    plans['a/b'] = { kinds: [rayJob] };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.loading).toBe(false));
    expect(harness.current.rows?.map(row => row.id).sort()).toEqual(
      [`a/${rayJob}`, `a/b/${rayJob}`].sort()
    );
  });

  it('reports a per-kind list error without making it fatal', async () => {
    plans['cluster-a'] = { kinds: ['broken', 'deployment'], failing: ['broken'] };

    const harness = renderHarness();

    await waitFor(() =>
      expect(failureMessage(harness.current, 'cluster-a\u0000broken')).toBe('broken failed to list')
    );
    expect(harness.current.error).toBeNull();
    expect(harness.current.rows).toEqual([{ id: 'cluster-a/deployment', name: 'deployment' }]);
  });

  // Receiving some rows does not mean every namespace succeeded, so the rows
  // stay in the table and the error is reported beside them.
  it('keeps the rows of a kind that listed one namespace and failed another', async () => {
    plans['cluster-a'] = { kinds: ['deployment'], partial: ['deployment'] };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.loading).toBe(false));
    expect(harness.current.rows).toEqual([{ id: 'cluster-a/deployment', name: 'deployment' }]);
    expect(failureMessage(harness.current, 'cluster-a\u0000deployment')).toBe(
      'deployment forbidden in team-b'
    );
    expect(harness.current.error).toBeNull();
  });

  it('drops a kind error once the fetcher reports the list recovered', async () => {
    plans['cluster-a'] = { kinds: ['deployment'], recovered: ['deployment'] };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.loading).toBe(false));
    expect(harness.current.rows).toEqual([{ id: 'cluster-a/deployment', name: 'deployment' }]);
    expect(harness.current.kindFailures).toEqual([]);
  });

  it('reports a kind whose group discovery failed, naming its cluster', async () => {
    plans['cluster-a'] = {
      kinds: ['deployment'],
      discoveryFailures: { rayjob: new Error('discovery failed for ray.io/v1') },
    };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.loading).toBe(false));
    expect(failureMessage(harness.current, 'cluster-a\u0000rayjob')).toBe(
      'discovery failed for ray.io/v1'
    );
    expect(harness.current.error).toBeNull();
  });

  // A context name can hold a newline (the URL carries it as %0A). Splitting
  // the selection on one started a fetcher for each half, for clusters that do
  // not exist.
  it('starts one fetcher for a context whose name contains a newline', async () => {
    clustersRef.current = ['west\nblue'];
    plans['west\nblue'] = { kinds: ['deployment'] };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.loading).toBe(false));
    const fetchers = harness.current.fetchers as { props: { cluster: string } }[];
    expect(fetchers.map(fetcher => fetcher.props.cluster)).toEqual(['west\nblue']);
    expect(harness.current.rows).toEqual([{ id: 'west\nblue/deployment', name: 'deployment' }]);
  });

  // Cluster names are kubeconfig context names the user chose, so they can
  // collide with Object.prototype members.
  it('loads a cluster whose name is an Object.prototype member', async () => {
    clustersRef.current = ['constructor', 'toString'];
    plans['constructor'] = { kinds: ['deployment'] };
    plans['toString'] = { kinds: [], error: new Error('toString unreachable') };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.loading).toBe(false));
    expect(harness.current.rows).toEqual([{ id: 'constructor/deployment', name: 'deployment' }]);
    expect(harness.current.errorsByCluster['toString']?.message).toBe('toString unreachable');
    expect(harness.current.errorsByCluster['constructor']).toBeUndefined();
    expect(harness.current.warningsByCluster['constructor']).toBeUndefined();
  });

  it('reports the error of a cluster named __proto__', async () => {
    clustersRef.current = ['__proto__'];
    Object.defineProperty(plans, '__proto__', {
      value: { kinds: [], error: new Error('proto unreachable') },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.loading).toBe(false));
    expect(Object.keys(harness.current.errorsByCluster)).toEqual(['__proto__']);
    expect(harness.current.error?.message).toBe('proto unreachable');
  });

  // useSelectedClusters is empty unless clusters are explicitly selected,
  // which is the ordinary single-cluster case.
  it('falls back to the current cluster when none are explicitly selected', async () => {
    clustersRef.current = [];
    currentRef.current = 'cluster-a';
    plans['cluster-a'] = { kinds: ['deployment'] };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.loading).toBe(false));
    expect(harness.current.rows).toEqual([{ id: 'cluster-a/deployment', name: 'deployment' }]);
  });

  // Discovery names the same kinds before any list resolves, so a deselected
  // cluster's rows would pass the loading gate on re-selection, and stay for
  // good if the new list failed.
  it('drops a deselected cluster rows rather than reusing them when it returns', async () => {
    clustersRef.current = ['cluster-a', 'cluster-b'];
    plans['cluster-a'] = { kinds: ['deployment'] };
    plans['cluster-b'] = { kinds: ['deployment'] };

    const harness = renderHarness();
    await waitFor(() => expect(harness.current.rows).toHaveLength(2));

    // cluster-a goes away.
    clustersRef.current = ['cluster-b'];
    harness.rerender();
    await waitFor(() => expect(harness.current.rows).toHaveLength(1));

    // It comes back, and its list has not resolved yet.
    plans['cluster-a'] = { kinds: ['deployment'], pending: ['deployment'] };
    clustersRef.current = ['cluster-a', 'cluster-b'];
    harness.rerender();

    await waitFor(() => expect(harness.current.loading).toBe(true));
    expect(harness.current.rows).toBeNull();
  });

  // The catalog still describes kinds without permission on kartas.run.ai, so
  // the rows show and the CR failure travels in the partial channel.
  it('shows rows and reports the cluster when its CRs are unreadable', async () => {
    plans['cluster-a'] = { kinds: ['deployment'], warning: new Error('kartas forbidden') };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.loading).toBe(false));
    expect(harness.current.rows).toEqual([{ id: 'cluster-a/deployment', name: 'deployment' }]);
    expect(harness.current.error).toBeNull();
    expect(harness.current.warningsByCluster['cluster-a']?.message).toBe('kartas forbidden');
    expect(harness.current.errorsByCluster['cluster-a']).toBeUndefined();
  });

  // Namespace a's rows would otherwise satisfy the loading gate under a
  // b-only selection, and stay on screen when b's list fails.
  it('drops rows from a previous namespace selection', async () => {
    namespacesRef.current = ['namespace-a'];
    plans['cluster-a'] = { kinds: ['deployment'] };

    const harness = renderHarness();
    await waitFor(() => expect(harness.current.rows).toHaveLength(1));

    // The selection changes and the new list fails for that kind.
    namespacesRef.current = ['namespace-b'];
    plans['cluster-a'] = { kinds: ['deployment'], failing: ['deployment'] };
    harness.rerender();

    await waitFor(() =>
      expect(failureMessage(harness.current, 'cluster-a\u0000deployment')).toBe(
        'deployment failed to list'
      )
    );
    // Not namespace-a's row.
    expect(harness.current.rows).toEqual([]);
  });

  // Scoped keys stop one selection reading another's, but a selection returned
  // to would read its own stale entries: they satisfy the loading gate before
  // any list resolves, so a workload deleted meanwhile renders as loaded.
  it('drops entries from a selection that is returned to', async () => {
    namespacesRef.current = ['namespace-a'];
    plans['cluster-a'] = { kinds: ['deployment'] };

    const harness = renderHarness();
    await waitFor(() => expect(harness.current.rows).toHaveLength(1));

    // Away, then back, with namespace-a's list now failing to resolve.
    namespacesRef.current = ['namespace-b'];
    harness.rerender();
    await waitFor(() => expect(harness.current.rows).toHaveLength(1));

    namespacesRef.current = ['namespace-a'];
    plans['cluster-a'] = { kinds: ['deployment'], pending: ['deployment'] };
    harness.rerender();

    // Nothing has reported for this selection, so there is nothing to show.
    await waitFor(() => expect(harness.current.loading).toBe(true));
    expect(harness.current.rows).toBeNull();
  });

  it('loads the engine again when a retry is asked for', async () => {
    useKartaWasm.mockReturnValue({ karta: null, loading: false, error: new Error('wasm failed') });
    plans['cluster-a'] = { kinds: [] };

    const harness = renderHarness();
    await waitFor(() => expect(harness.current.engineError).not.toBeNull());
    const attemptsBefore = useKartaWasm.mock.calls.length;

    act(() => harness.current.retryEngine());

    // Called again with a new attempt, which is what re-runs the load.
    expect(useKartaWasm.mock.calls.length).toBeGreaterThan(attemptsBefore);
    expect(useKartaWasm.mock.calls.slice(-1)[0]?.[0]).toBe(1);
  });

  // The fetchers are unmounted while the failure shows, so what they reported
  // stays in the hook, engine message included. Without a reset it surfaces as
  // a cluster failure the moment the engine error clears.
  it('drops what the fetchers reported before the failure when a retry is asked for', async () => {
    useKartaWasm.mockReturnValue({ karta: null, loading: false, error: new Error('wasm failed') });
    plans['cluster-a'] = { kinds: [], error: new Error('wasm failed') };
    const harness = renderHarness();
    await waitFor(() => expect(harness.current.engineError).not.toBeNull());
    await waitFor(() => expect(harness.current.errorsByCluster).toHaveProperty(['cluster-a']));

    useKartaWasm.mockReturnValue({ karta: null, loading: true, error: null });
    act(() => harness.current.retryEngine());

    expect(harness.current.errorsByCluster).toEqual({});
  });

  // The page unmounts the fetchers while the failure shows. What they reported
  // before stays in the hook, and stale rows would satisfy the wait for the
  // fresh ones, so the table would read as loaded with the old data.
  it('forgets rows and kind errors from before the failure when a retry is asked for', async () => {
    plans['cluster-a'] = { kinds: ['deployment', 'pytorchjob'], partial: ['pytorchjob'] };
    let latest: UseWorkloadRowsResult | undefined;
    function PageLike() {
      latest = useWorkloadRows();
      return <>{latest.engineError ? null : latest.fetchers}</>;
    }
    const { rerender } = render(<PageLike />);
    await waitFor(() => expect(latest?.rows).toHaveLength(2));
    expect(failureMessage(latest, 'cluster-a\u0000pytorchjob')).toBeDefined();

    useKartaWasm.mockReturnValue({ karta: null, loading: false, error: new Error('wasm failed') });
    rerender(<PageLike />);
    expect(latest?.engineError).not.toBeNull();

    // The fresh fetchers report their cluster but no rows yet.
    plans['cluster-a'] = {
      kinds: ['deployment', 'pytorchjob'],
      pending: ['deployment', 'pytorchjob'],
    };
    useKartaWasm.mockReturnValue({ karta: {}, loading: false, error: null });
    act(() => latest?.retryEngine());

    expect(latest?.rows).toBeNull();
    expect(latest?.kindFailures).toEqual([]);
  });

  // Rows are metadata and need no engine, so the hook keeps returning them. The
  // page decides what to show.
  it('reports an engine failure and still returns the rows', async () => {
    useKartaWasm.mockReturnValue({
      karta: null,
      loading: false,
      error: new Error('wasm load failed'),
    });
    plans['cluster-a'] = { kinds: ['deployment'] };

    const harness = renderHarness();

    await waitFor(() => expect(harness.current.loading).toBe(false));
    expect(harness.current.engineError?.message).toBe('wasm load failed');
    expect(harness.current.error).toBeNull();
    expect(harness.current.rows).toEqual([{ id: 'cluster-a/deployment', name: 'deployment' }]);
  });
});
