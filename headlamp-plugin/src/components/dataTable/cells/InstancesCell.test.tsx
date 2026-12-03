// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useListMock, makeClassMock, getAllowedNamespaces } = vi.hoisted(() => {
  const useListMock = vi.fn();
  return {
    useListMock,
    makeClassMock: vi.fn(() => ({ useList: useListMock })),
    getAllowedNamespaces: vi.fn(() => [] as string[]),
  };
});
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { crd: { makeCustomResourceClass: makeClassMock }, cluster: { getAllowedNamespaces } },
}));

import {
  InstancesErrorContext,
  type ReportInstancesError,
} from '../../definitions/InstancesErrorContext';
import { InstancesCell } from './InstancesCell';

const kind = { group: 'apps', version: 'v1', kind: 'Deployment' };
const served = { plural: 'deployments', namespaced: true };

function item(metadata: Record<string, unknown> = {}) {
  return { jsonData: { metadata: { name: 'a', ...metadata } } };
}

// A namespaced kind listed once for the whole cluster: the completed response
// names no namespace.
function clusterWide(items: unknown[]) {
  return Object.assign([items, null], {
    clusterResults: { c: { data: { cluster: 'c' } } },
    isLoading: false,
    isFetching: false,
  });
}

describe('InstancesCell', () => {
  beforeEach(() => {
    useListMock.mockReset();
    makeClassMock.mockClear();
    getAllowedNamespaces.mockReset();
    getAllowedNamespaces.mockReturnValue([]);
  });

  it('waits for discovery without listing anything', () => {
    render(<InstancesCell cluster="c" kind={kind} discovery={{ phase: 'loading' }} />);
    expect(screen.getByLabelText('loading').getAttribute('title')).toMatch(/API discovery/);
    expect(screen.getByRole('status', { name: 'loading' })).toBeTruthy();
    expect(useListMock).not.toHaveBeenCalled();
  });

  it('shows a missing CRD as informational, not as zero or an error', () => {
    render(<InstancesCell cluster="c" kind={kind} discovery={{ phase: 'missing' }} />);
    // The icon says it; a dash beside it would repeat it.
    expect(
      screen.getByRole('button', { name: 'Not installed', description: /CRD is not installed/ })
        .textContent
    ).toBe('');
    expect(screen.queryByText('0')).toBeNull();
    expect(useListMock).not.toHaveBeenCalled();
  });

  it('shows a failed discovery as an error', () => {
    render(
      <InstancesCell cluster="c" kind={kind} discovery={{ phase: 'failed', forbidden: false }} />
    );
    expect(screen.getByText('Error')).toBeTruthy();
  });

  it('shows a discovery the cluster refused as not authorized, like a refused list', () => {
    render(
      <InstancesCell cluster="c" kind={kind} discovery={{ phase: 'failed', forbidden: true }} />
    );
    expect(screen.getByText('Not authorized')).toBeTruthy();
    expect(screen.queryByText('Error')).toBeNull();
  });

  it('lets the keyboard reach the cause of an error and the not-installed note', () => {
    const { unmount } = render(
      <InstancesCell cluster="c" kind={kind} discovery={{ phase: 'failed', forbidden: false }} />
    );
    const error = screen.getByRole('button', {
      name: 'Error',
      description: 'Could not discover whether this kind exists',
    });
    expect(error.getAttribute('tabindex')).toBe('0');
    unmount();

    render(<InstancesCell cluster="c" kind={kind} discovery={{ phase: 'missing' }} />);
    expect(
      screen
        .getByRole('button', { name: 'Not installed', description: /CRD is not installed/ })
        .getAttribute('tabindex')
    ).toBe('0');
  });

  it('counts live workloads of the given cluster, leaving out controller-owned ones', () => {
    useListMock.mockReturnValue(
      clusterWide([
        item(),
        item({ name: 'b' }),
        item({ name: 'c', ownerReferences: [{ controller: true }] }),
      ])
    );
    render(<InstancesCell cluster="c" kind={kind} discovery={{ phase: 'served', served }} />);
    expect(screen.getByText('2')).toBeTruthy();
    // An interval is what keeps Headlamp from opening a watch for every row.
    expect(useListMock).toHaveBeenCalledWith({ cluster: 'c', refetchInterval: 60_000 });
  });

  it('shows a dash instead of a partial count when the cluster limits the namespaces', () => {
    getAllowedNamespaces.mockReturnValue(['team-a']);
    render(<InstancesCell cluster="c" kind={kind} discovery={{ phase: 'served', served }} />);
    const dash = screen.getByRole('button', { name: 'No count', description: /limits Headlamp/ });
    expect(dash.textContent).toBe('-');
    expect(getAllowedNamespaces).toHaveBeenCalledWith('c');
    expect(useListMock).not.toHaveBeenCalled();
  });

  it('still counts a cluster-scoped kind when the cluster limits the namespaces', () => {
    getAllowedNamespaces.mockReturnValue(['team-a']);
    useListMock.mockReturnValue([[item(), item({ name: 'b' })], null]);
    render(
      <InstancesCell
        cluster="c"
        kind={{ group: 'milvus.io', version: 'v1beta1', kind: 'Milvus' }}
        discovery={{ phase: 'served', served: { plural: 'milvuses', namespaced: false } }}
      />
    );
    expect(screen.getByText('2')).toBeTruthy();
  });

  describe('a list that was not read cluster-wide', () => {
    // What useList returns: the items and the error, and under `clusterResults`
    // the completed response of each cluster, which names the namespace asked.
    const listResult = (
      items: unknown[] | null,
      clusterResults: Record<string, unknown>,
      { error = null, isFetching = false }: { error?: unknown; isFetching?: boolean } = {}
    ) => Object.assign([items, error], { clusterResults, isLoading: false, isFetching });
    const completed = (namespace?: string) => ({ c: { data: { cluster: 'c', namespace } } });
    const served$ = { phase: 'served' as const, served };
    const dash = () =>
      screen.getByRole('button', { name: 'No count', description: /limits Headlamp/ });

    it('shows a dash, not 0, when the selector matched no namespace and nothing was asked', () => {
      useListMock.mockReturnValue(listResult(null, {}));
      render(<InstancesCell cluster="c" kind={kind} discovery={served$} />);
      expect(dash().textContent).toBe('-');
      expect(screen.queryByText('0')).toBeNull();
      expect(screen.queryByLabelText('loading')).toBeNull();
    });

    it('shows a dash, not the count, when only a namespace was listed', () => {
      useListMock.mockReturnValue(listResult([item()], completed('team-a')));
      render(<InstancesCell cluster="c" kind={kind} discovery={served$} />);
      expect(dash().textContent).toBe('-');
      expect(screen.queryByText('1')).toBeNull();
    });

    it('follows the selector on the same mounted cell', () => {
      getAllowedNamespaces.mockReturnValue([]);
      useListMock.mockReturnValue(listResult(null, {}));
      const { rerender } = render(<InstancesCell cluster="c" kind={kind} discovery={served$} />);
      expect(dash()).toBeTruthy();

      // team-a starts matching, and Headlamp lists only that namespace.
      useListMock.mockReturnValue(listResult([item()], completed('team-a')));
      rerender(<InstancesCell cluster="c" kind={kind} discovery={served$} />);
      expect(dash()).toBeTruthy();
      expect(screen.queryByText('1')).toBeNull();
    });

    it('counts a cluster-wide list, and shows 0 when that list is empty', () => {
      useListMock.mockReturnValue(listResult([item(), item({ name: 'b' })], completed()));
      const { unmount } = render(<InstancesCell cluster="c" kind={kind} discovery={served$} />);
      expect(screen.getByText('2')).toBeTruthy();
      unmount();

      useListMock.mockReturnValue(listResult([], completed()));
      render(<InstancesCell cluster="c" kind={kind} discovery={served$} />);
      expect(screen.getByText('0')).toBeTruthy();
    });

    it('waits for the first request, which reports fetching and not loading', () => {
      useListMock.mockReturnValue(listResult(null, {}, { isFetching: true }));
      render(<InstancesCell cluster="c" kind={kind} discovery={served$} />);
      expect(screen.getByLabelText('loading')).toBeTruthy();
    });
  });

  it('shows zero instances as a plain 0', () => {
    useListMock.mockReturnValue(clusterWide([]));
    render(<InstancesCell cluster="c" kind={kind} discovery={{ phase: 'served', served }} />);
    expect(screen.getByText('0')).toBeTruthy();
  });

  it('tells an RBAC failure apart from other errors', () => {
    useListMock.mockReturnValue([null, { status: 403, message: 'forbidden' }]);
    const { unmount } = render(
      <InstancesCell cluster="c" kind={kind} discovery={{ phase: 'served', served }} />
    );
    const dash = screen.getByRole('button', { name: 'No count' });
    expect(dash.textContent).toBe('-');
    expect(dash.getAttribute('tabindex')).toBe('0');
    expect(screen.queryByText('Not authorized')).toBeNull();
    unmount();

    useListMock.mockReturnValue([null, { status: 500, message: 'boom' }]);
    render(<InstancesCell cluster="c" kind={kind} discovery={{ phase: 'served', served }} />);
    expect(screen.getByText('Error')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Error', description: 'boom' })).toBeTruthy();
  });

  describe('telling the page that a list failed', () => {
    const served$ = { phase: 'served' as const, served };
    const renderWith = (report: ReportInstancesError) =>
      render(
        <InstancesErrorContext.Provider value={report}>
          <InstancesCell cluster="c" kind={kind} discovery={served$} />
        </InstancesErrorContext.Provider>
      );

    it('reports a list that failed, and keeps showing the error in the cell', () => {
      const error = { status: 503, message: 'unavailable' };
      useListMock.mockReturnValue([null, error]);
      const report = vi.fn<ReportInstancesError>();
      renderWith(report);
      expect(report).toHaveBeenCalledWith('c', kind, error, expect.any(String));
      expect(
        screen.getByRole('button', { name: 'Error', description: 'unavailable' })
      ).toBeTruthy();
    });

    it('does not report a refusal, which asking again cannot change', () => {
      useListMock.mockReturnValue([null, { status: 403, message: 'forbidden' }]);
      const report = vi.fn<ReportInstancesError>();
      renderWith(report);
      expect(report).not.toHaveBeenCalledWith('c', kind, expect.anything(), expect.anything());
    });

    it('clears the report when the list recovers and when the cell goes away', () => {
      useListMock.mockReturnValue([null, { status: 503, message: 'unavailable' }]);
      const report = vi.fn<ReportInstancesError>();
      const { rerender, unmount } = renderWith(report);
      report.mockClear();

      useListMock.mockReturnValue(clusterWide([item()]));
      rerender(
        <InstancesErrorContext.Provider value={report}>
          <InstancesCell cluster="c" kind={kind} discovery={served$} />
        </InstancesErrorContext.Provider>
      );
      expect(report).toHaveBeenLastCalledWith('c', kind, null, expect.any(String));
      expect(screen.getByText('1')).toBeTruthy();

      report.mockClear();
      unmount();
      expect(report).toHaveBeenCalledWith('c', kind, null, expect.any(String));
    });

    it('reports each row under its own id, and clears only its own', () => {
      useListMock.mockReturnValue([null, { status: 503, message: 'unavailable' }]);
      const report = vi.fn<ReportInstancesError>();
      const rows = (count: number) => (
        <InstancesErrorContext.Provider value={report}>
          {Array.from({ length: count }, (_, index) => (
            <InstancesCell key={index} cluster="c" kind={kind} discovery={served$} />
          ))}
        </InstancesErrorContext.Provider>
      );
      const { rerender } = render(rows(2));

      const reporters = report.mock.calls.filter(call => call[2]).map(call => call[3]);
      expect(reporters).toHaveLength(2);
      expect(new Set(reporters).size).toBe(2);

      // The second row goes away: only its own report is cleared.
      report.mockClear();
      rerender(rows(1));
      const cleared = report.mock.calls.filter(call => call[2] === null).map(call => call[3]);
      expect(cleared).toHaveLength(1);
      expect(reporters).toContain(cleared[0]);
    });
  });

  it('builds the list class from the plural and scope discovery gave', () => {
    useListMock.mockReturnValue([[], null]);
    const milvus = { group: 'milvus.io', version: 'v1beta1', kind: 'Milvus' };
    render(
      <InstancesCell
        cluster="c"
        kind={milvus}
        discovery={{ phase: 'served', served: { plural: 'milvuses', namespaced: false } }}
      />
    );
    expect(makeClassMock).toHaveBeenCalledWith({
      apiInfo: [{ group: 'milvus.io', version: 'v1beta1' }],
      kind: 'Milvus',
      pluralName: 'milvuses',
      singularName: 'milvus',
      isNamespaced: false,
    });
  });

  it('shows a placeholder while the list loads', () => {
    useListMock.mockReturnValue(
      Object.assign([null, null], { clusterResults: {}, isLoading: false, isFetching: true })
    );
    render(<InstancesCell cluster="c" kind={kind} discovery={{ phase: 'served', served }} />);
    expect(screen.getByLabelText('loading').getAttribute('title')).toBe(
      'Loading the Deployment objects of this cluster'
    );
  });
});
