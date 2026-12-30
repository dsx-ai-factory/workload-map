// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useListMock, makeClassMock, evaluatePhases, useThrottleMock } = vi.hoisted(() => {
  const useListMock = vi.fn();
  return {
    useListMock,
    makeClassMock: vi.fn(() => ({ useList: useListMock })),
    evaluatePhases: vi.fn(),
    // Identity here: the throttle's own behaviour is Headlamp's, and delaying
    // every rerender by a second would only make these tests slow.
    useThrottleMock: vi.fn((value: unknown) => value),
  };
});
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { crd: { makeCustomResourceClass: makeClassMock } },
}));
vi.mock('../../../lib/karta/kartaUtil', () => ({ evaluatePhases }));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  useThrottle: useThrottleMock,
}));

import type { Definition } from '../../../k8s/definitions';
import { KindFetcher } from './KindFetcher';

const deploymentGVK = { group: 'apps', version: 'v1', kind: 'Deployment' };
const deploymentKey = 'apps/v1, Kind=Deployment';

function definition(resourceVersion?: string): Definition {
  return {
    karta: {
      apiVersion: 'run.ai/v1alpha1',
      kind: 'Karta',
      metadata: { name: 'deployment', resourceVersion },
      spec: { structureDefinition: { rootComponent: { kind: deploymentGVK } } },
    },
    origin: 'catalog',
    rootKind: deploymentGVK,
  };
}

function item(resourceVersion: string, metadata: Record<string, unknown> = {}) {
  return {
    cluster: 'local',
    jsonData: {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'api', namespace: 'default', uid: 'uid-1', resourceVersion, ...metadata },
    },
  };
}

// useList returns a tuple that also carries the query fields, so a mocked
// result has to be both to exercise the loading gate.
function listResult(items: unknown[] | null, error: unknown, isLoading = false) {
  const result: any = [items, error];
  result.items = items;
  result.isLoading = isLoading;
  return result;
}

describe('KindFetcher', () => {
  beforeEach(() => {
    evaluatePhases.mockReset();
    useListMock.mockReset();
    useThrottleMock.mockReset();
    useThrottleMock.mockImplementation((value: unknown) => value);
  });

  // Without the cluster, useList spans every selected cluster, and those
  // workloads would be read through this cluster's definitions.
  it('lists the workloads of the given cluster only', () => {
    useListMock.mockReturnValue([[], null]);

    render(
      <KindFetcher
        definition={definition()}
        cluster="cluster-a"
        plural="reactors"
        namespaced
        onRows={vi.fn()}
        onError={vi.fn()}
      />
    );

    expect(useListMock).toHaveBeenCalledWith({ cluster: 'cluster-a' });
  });

  // The plural and the scope come from discovery, in that order at the call.
  it('builds the list class from the plural and the scope it was given', () => {
    useListMock.mockReturnValue([[], null]);
    makeClassMock.mockClear();

    render(
      <KindFetcher
        definition={definition()}
        cluster="cluster-a"
        plural="reactors"
        namespaced={false}
        onRows={vi.fn()}
        onError={vi.fn()}
      />
    );

    expect(makeClassMock).toHaveBeenCalledWith({
      apiInfo: [{ group: 'apps', version: 'v1' }],
      kind: 'Deployment',
      pluralName: 'reactors',
      singularName: 'deployment',
      isNamespaced: false,
    });
  });

  // Narrowing the request, not the rendered rows, is the point: an unselected
  // namespace is never fetched and never evaluated.
  it('asks only for the chosen namespaces', () => {
    useListMock.mockReturnValue([[], null]);

    render(
      <KindFetcher
        definition={definition()}
        cluster="cluster-a"
        plural="reactors"
        namespaced
        namespaces={['default', 'kube-system']}
        onRows={vi.fn()}
        onError={vi.fn()}
      />
    );

    expect(useListMock).toHaveBeenCalledWith({
      cluster: 'cluster-a',
      namespace: ['default', 'kube-system'],
    });
  });

  // undefined means every namespace, where [] would ask for none.
  it('asks for every namespace when none are chosen', () => {
    useListMock.mockReturnValue([[], null]);

    render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={vi.fn()} onError={vi.fn()} />);

    expect(useListMock).toHaveBeenCalledWith({ cluster: 'cluster-a', namespace: undefined });
  });

  // A watch can deliver events faster than the table can usefully repaint, and
  // every repaint reprojects every row.
  it('throttles the list before projecting rows', () => {
    const items = [item('1')];
    useListMock.mockReturnValue([items, null]);

    render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={vi.fn()} onError={vi.fn()} />);

    expect(useThrottleMock).toHaveBeenCalledWith({ items, namespaceKey: '' }, 1000);
  });

  // The throttle holds the previous value for up to an interval, so a
  // selection whose list resolves inside that window would otherwise publish
  // the old namespaces' rows as the new ones.
  it('withholds rows held over from a previous namespace selection', async () => {
    const held = [item('1')];
    // Stuck on the previous selection, as the throttle is between intervals.
    useThrottleMock.mockReturnValue({ items: held, namespaceKey: 'default' });
    useListMock.mockReturnValue([held, null]);
    const onRows = vi.fn();

    render(
      <KindFetcher
        definition={definition()}
        cluster="cluster-a"
        plural="reactors"
        namespaced
        namespaces={['kube-system']}
        onRows={onRows}
        onError={vi.fn()}
      />
    );

    await waitFor(() => expect(useThrottleMock).toHaveBeenCalled());
    expect(onRows).not.toHaveBeenCalled();
  });

  it('computes status once per workload and reuses it when resourceVersion is unchanged', async () => {
    evaluatePhases.mockResolvedValue(['Running']);
    useListMock.mockReturnValue([[item('1')], null]);
    const onRows = vi.fn();
    const onError = vi.fn();

    const { rerender } = render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);

    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(onRows).toHaveBeenLastCalledWith(deploymentKey, [expect.objectContaining({ phases: ['Running'] })])
    );

    // Same resourceVersion, new items array reference (a poll tick) — must
    // not recompute status.
    useListMock.mockReturnValue([[item('1')], null]);
    rerender(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);

    await waitFor(() => expect(onRows).toHaveBeenLastCalledWith(deploymentKey, expect.any(Array)));
    expect(evaluatePhases).toHaveBeenCalledTimes(1);
  });

  it('recomputes status when resourceVersion changes', async () => {
    evaluatePhases.mockResolvedValueOnce(['Running']).mockResolvedValueOnce(['Failed']);
    useListMock.mockReturnValue([[item('1')], null]);
    const onRows = vi.fn();
    const onError = vi.fn();

    const { rerender } = render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);
    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(1));

    useListMock.mockReturnValue([[item('2')], null]);
    rerender(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);

    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(onRows).toHaveBeenLastCalledWith(deploymentKey, [expect.objectContaining({ phases: ['Failed'] })])
    );
  });

  it('discards a stale evaluatePhases result that resolves after a newer one', async () => {
    let resolveV1: (phases: string[]) => void = () => {};
    const v1Promise = new Promise<string[]>(resolve => {
      resolveV1 = resolve;
    });
    evaluatePhases.mockReturnValueOnce(v1Promise).mockResolvedValueOnce(['Initializing']);
    useListMock.mockReturnValue([[item('1')], null]);
    const onRows = vi.fn();
    const onError = vi.fn();

    const { rerender } = render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);
    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(1));

    // A newer resourceVersion supersedes the still-pending v1 call before it
    // resolves.
    useListMock.mockReturnValue([[item('2')], null]);
    rerender(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);
    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(onRows).toHaveBeenLastCalledWith(deploymentKey, [expect.objectContaining({ phases: ['Initializing'] })])
    );

    // The stale v1 call finally resolves — must not overwrite the cache
    // with ["Running"] now that v2's ["Initializing"] is current.
    resolveV1(['Running']);
    await v1Promise;

    useListMock.mockReturnValue([[item('2')], null]);
    rerender(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);
    await waitFor(() =>
      expect(onRows).toHaveBeenLastCalledWith(deploymentKey, [expect.objectContaining({ phases: ['Initializing'] })])
    );
  });

  // Keeping the last phases would present a stale status as current.
  it('clears the old phases and reports the error when a later evaluation fails', async () => {
    evaluatePhases.mockResolvedValueOnce(['Running']).mockRejectedValueOnce(new Error('engine unavailable'));
    useListMock.mockReturnValue([[item('1')], null]);
    const onRows = vi.fn();
    const onError = vi.fn();

    const { rerender } = render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);
    await waitFor(() =>
      expect(onRows).toHaveBeenLastCalledWith(deploymentKey, [expect.objectContaining({ phases: ['Running'] })])
    );

    useListMock.mockReturnValue([[item('2')], null]);
    rerender(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);

    await waitFor(() =>
      expect(onRows).toHaveBeenLastCalledWith(deploymentKey, [
        expect.objectContaining({ name: 'api', phases: [], statusError: 'engine unavailable' }),
      ])
    );
  });

  it('clears the error once a later evaluation succeeds', async () => {
    evaluatePhases.mockRejectedValueOnce(new Error('engine unavailable')).mockResolvedValueOnce(['Running']);
    useListMock.mockReturnValue([[item('1')], null]);
    const onRows = vi.fn();
    const onError = vi.fn();

    const { rerender } = render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);
    await waitFor(() =>
      expect(onRows).toHaveBeenLastCalledWith(deploymentKey, [
        expect.objectContaining({ statusError: 'engine unavailable' }),
      ])
    );

    useListMock.mockReturnValue([[item('2')], null]);
    rerender(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);

    await waitFor(() => {
      const [row] = onRows.mock.lastCall?.[1] ?? [];
      expect(row?.phases).toEqual(['Running']);
      expect(row).not.toHaveProperty('statusError');
    });
  });

  // A failure of an evaluation that a newer one has superseded says nothing
  // about the workload's current status.
  it('ignores a late failure that a newer evaluation has superseded', async () => {
    let rejectV1: (error: Error) => void = () => {};
    const v1Promise = new Promise<string[]>((_resolve, reject) => {
      rejectV1 = reject;
    });
    evaluatePhases.mockReturnValueOnce(v1Promise).mockResolvedValueOnce(['Running']);
    useListMock.mockReturnValue([[item('1')], null]);
    const onRows = vi.fn();
    const onError = vi.fn();

    const { rerender } = render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);
    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(1));

    useListMock.mockReturnValue([[item('2')], null]);
    rerender(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);
    await waitFor(() =>
      expect(onRows).toHaveBeenLastCalledWith(deploymentKey, [expect.objectContaining({ phases: ['Running'] })])
    );

    rejectV1(new Error('late failure'));
    await v1Promise.catch(() => {});

    useListMock.mockReturnValue([[item('2')], null]);
    rerender(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);
    await waitFor(() => expect(onRows).toHaveBeenLastCalledWith(deploymentKey, expect.any(Array)));
    const [row] = onRows.mock.lastCall?.[1] ?? [];
    expect(row.phases).toEqual(['Running']);
    expect(row).not.toHaveProperty('statusError');
  });

  // The same workload yields different phases under an edited definition, so
  // the cache cannot survive the change.
  it('recomputes status when the definition changes but the workload does not', async () => {
    evaluatePhases.mockResolvedValueOnce(['Running']).mockResolvedValueOnce(['Degraded']);
    useListMock.mockReturnValue([[item('1')], null]);
    const onRows = vi.fn();
    const onError = vi.fn();

    const { rerender } = render(<KindFetcher definition={definition('10')} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);
    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(1));

    useListMock.mockReturnValue([[item('1')], null]);
    rerender(<KindFetcher definition={definition('11')} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);

    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(onRows).toHaveBeenLastCalledWith(deploymentKey, [expect.objectContaining({ phases: ['Degraded'] })])
    );
  });

  // useKartaDefinitions rebuilds its Definition objects every render, so a new
  // object with unchanged content must not invalidate anything.
  it('keeps cached status when an unchanged definition arrives as a new object', async () => {
    evaluatePhases.mockResolvedValue(['Running']);
    useListMock.mockReturnValue([[item('1')], null]);
    const onRows = vi.fn();
    const onError = vi.fn();

    const { rerender } = render(<KindFetcher definition={definition('10')} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);
    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(1));

    rerender(<KindFetcher definition={definition('10')} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);

    await waitFor(() => expect(onRows).toHaveBeenLastCalledWith(deploymentKey, expect.any(Array)));
    expect(evaluatePhases).toHaveBeenCalledTimes(1);
  });

  // Otherwise a long-lived page accumulates an entry per workload it has ever
  // seen, which job churn makes unbounded.
  it('drops cached status for workloads that are no longer listed', async () => {
    evaluatePhases.mockResolvedValue(['Running']);
    useListMock.mockReturnValue([[item('1')], null]);
    const onRows = vi.fn();
    const onError = vi.fn();

    const { rerender } = render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);
    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(1));

    // The workload goes away, which must evict it.
    useListMock.mockReturnValue([[], null]);
    rerender(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);
    await waitFor(() => expect(onRows).toHaveBeenLastCalledWith(deploymentKey, []));

    // It comes back unchanged: a surviving entry would be reused and skip the
    // call, so a second call proves the first was evicted.
    useListMock.mockReturnValue([[item('1')], null]);
    rerender(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);

    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(2));
  });

  // With allowed namespaces configured, useList runs a query per namespace and
  // hands back the ones that resolved while the rest are pending. Reporting
  // then would show a partial list as the whole of it.
  it('waits for every namespace query before reporting rows', async () => {
    evaluatePhases.mockResolvedValue(['Running']);
    useListMock.mockReturnValue(listResult([], null, true));
    const onRows = vi.fn();
    const onError = vi.fn();

    const { rerender } = render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);

    // Empty items with the query still loading must not report, or the table
    // settles on "no workloads" while a namespace is outstanding.
    expect(onRows).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    useListMock.mockReturnValue(listResult([item('1')], null, false));
    rerender(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);

    await waitFor(() => expect(onRows).toHaveBeenCalledWith(deploymentKey, expect.any(Array)));
  });

  // A Deployment and its pods are one workload described at two levels, and
  // the catalog describes both, so listing each would show it twice.
  it('skips a workload a controller owns, and its status call with it', async () => {
    evaluatePhases.mockResolvedValue(['Running']);
    useListMock.mockReturnValue([
      [
        item('1', { name: 'owned', uid: 'uid-owned', ownerReferences: [{ controller: true }] }),
        item('1', { name: 'root', uid: 'uid-root' }),
      ],
      null,
    ]);
    const onRows = vi.fn();

    render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={vi.fn()} />);

    await waitFor(() => expect(onRows).toHaveBeenCalled());
    expect(onRows.mock.calls.slice(-1)[0]?.[1]).toEqual([expect.objectContaining({ name: 'root' })]);
    // The skipped workload costs no WASM call.
    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(1));
  });

  // An ownerReference without controller:true is a reference, not a manager.
  it('keeps a workload whose owner reference is not the controller', async () => {
    evaluatePhases.mockResolvedValue(['Running']);
    useListMock.mockReturnValue([
      [item('1', { ownerReferences: [{ controller: false }] })],
      null,
    ]);
    const onRows = vi.fn();

    render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={vi.fn()} />);

    await waitFor(() => expect(onRows).toHaveBeenCalled());
    expect(onRows.mock.calls.slice(-1)[0]?.[1]).toHaveLength(1);
  });

  // Headlamp can return the workloads of team-a together with a 403 from
  // team-b. The readable ones must still reach the table, with the error
  // reported beside them.
  it('reports the rows of a readable namespace together with the error of a forbidden one', async () => {
    evaluatePhases.mockResolvedValue(['Running']);
    useListMock.mockReturnValue([
      [item('1', { namespace: 'team-a' })],
      { message: 'namespace team-b is forbidden' },
    ]);
    const onRows = vi.fn();
    const onError = vi.fn();

    render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced namespaces={['team-a', 'team-b']} onRows={onRows} onError={onError} />);

    expect(onError).toHaveBeenCalledWith(deploymentKey, new Error('namespace team-b is forbidden'));
    await waitFor(() =>
      expect(onRows).toHaveBeenLastCalledWith(deploymentKey, [
        expect.objectContaining({ namespace: 'team-a', phases: ['Running'] }),
      ])
    );
  });

  it('clears the reported error once the list no longer fails', () => {
    useListMock.mockReturnValue([[item('1')], { message: 'boom' }]);
    const onError = vi.fn();
    const { rerender } = render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={vi.fn()} onError={onError} />);

    useListMock.mockReturnValue([[item('1')], null]);
    rerender(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={vi.fn()} onError={onError} />);

    expect(onError).toHaveBeenLastCalledWith(deploymentKey, null);
  });

  it('surfaces the list error without calling evaluatePhases', () => {
    useListMock.mockReturnValue([null, { message: 'boom' }]);
    const onRows = vi.fn();
    const onError = vi.fn();

    render(<KindFetcher definition={definition()} cluster="cluster-a" plural="reactors" namespaced onRows={onRows} onError={onError} />);

    expect(onError).toHaveBeenCalledWith(deploymentKey, new Error('boom'));
    expect(evaluatePhases).not.toHaveBeenCalled();
  });

  // Instances only: a kind with nothing running reports no rows and no error,
  // and no placeholder stands in for it.
  it('reports no rows and no error for a kind with zero instances', () => {
    useListMock.mockReturnValue([[], null]);
    const onRows = vi.fn();
    const onError = vi.fn();

    render(
      <KindFetcher
        definition={definition()}
        cluster="cluster-a"
        plural="reactors"
        namespaced
        onRows={onRows}
        onError={onError}
      />
    );

    expect(onRows).toHaveBeenLastCalledWith(deploymentKey, []);
    expect(onError).toHaveBeenLastCalledWith(deploymentKey, null);
    expect(evaluatePhases).not.toHaveBeenCalled();
  });
});
