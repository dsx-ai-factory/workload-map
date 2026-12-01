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
    useListMock.mockReturnValue([
      [item(), item({ name: 'b' }), item({ name: 'c', ownerReferences: [{ controller: true }] })],
      null,
    ]);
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

  it('shows zero instances as a plain 0', () => {
    useListMock.mockReturnValue([[], null]);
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
      expect(report).toHaveBeenCalledWith('c', kind, error);
      expect(
        screen.getByRole('button', { name: 'Error', description: 'unavailable' })
      ).toBeTruthy();
    });

    it('does not report a refusal, which asking again cannot change', () => {
      useListMock.mockReturnValue([null, { status: 403, message: 'forbidden' }]);
      const report = vi.fn<ReportInstancesError>();
      renderWith(report);
      expect(report).not.toHaveBeenCalledWith('c', kind, expect.anything());
    });

    it('clears the report when the list recovers and when the cell goes away', () => {
      useListMock.mockReturnValue([null, { status: 503, message: 'unavailable' }]);
      const report = vi.fn<ReportInstancesError>();
      const { rerender, unmount } = renderWith(report);
      report.mockClear();

      useListMock.mockReturnValue([[item()], null]);
      rerender(
        <InstancesErrorContext.Provider value={report}>
          <InstancesCell cluster="c" kind={kind} discovery={served$} />
        </InstancesErrorContext.Provider>
      );
      expect(report).toHaveBeenLastCalledWith('c', kind, null);
      expect(screen.getByText('1')).toBeTruthy();

      report.mockClear();
      unmount();
      expect(report).toHaveBeenCalledWith('c', kind, null);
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
    useListMock.mockReturnValue([null, null]);
    render(<InstancesCell cluster="c" kind={kind} discovery={{ phase: 'served', served }} />);
    expect(screen.getByLabelText('loading').getAttribute('title')).toBe(
      'Loading the Deployment objects of this cluster'
    );
  });
});
