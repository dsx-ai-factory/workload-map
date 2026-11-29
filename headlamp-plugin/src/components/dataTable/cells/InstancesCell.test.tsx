// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useListMock, makeClassMock } = vi.hoisted(() => {
  const useListMock = vi.fn();
  return { useListMock, makeClassMock: vi.fn(() => ({ useList: useListMock })) };
});
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { crd: { makeCustomResourceClass: makeClassMock } },
}));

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
    const error = screen.getByText('Error').closest('[tabindex]')!;
    expect(error.getAttribute('tabindex')).toBe('0');
    expect(error.getAttribute('title')).toBe('Could not discover whether this kind exists');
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
    const dash = screen.getByText('-');
    expect(dash.getAttribute('tabindex')).toBe('0');
    expect(dash.getAttribute('title')).toMatch(/not allowed to list this kind/);
    expect(screen.queryByText('Not authorized')).toBeNull();
    unmount();

    useListMock.mockReturnValue([null, { status: 500, message: 'boom' }]);
    render(<InstancesCell cluster="c" kind={kind} discovery={{ phase: 'served', served }} />);
    expect(screen.getByText('Error')).toBeTruthy();
    expect(screen.getByText('Error').closest('[tabindex]')?.getAttribute('title')).toBe('boom');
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
