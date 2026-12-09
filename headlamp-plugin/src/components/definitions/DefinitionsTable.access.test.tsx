// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { clustersRef, getAuthorization, permissions, crd } = vi.hoisted(() => ({
  // What reading the Karta CRD comes back with.
  crd: { answer: [{ metadata: { name: 'kartas.run.ai' } }, null] as unknown[] },
  clustersRef: { current: ['west'] as string[] },
  getAuthorization: vi.fn(),
  permissions: new Map<string, 'allowed' | 'denied' | 'failed' | 'pending'>(),
}));

vi.mock('../../hooks/useClusters/useClusters', () => ({ useClusters: () => clustersRef.current }));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({ DateLabel: () => null }));
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: {
    crd: { makeCustomResourceClass: () => ({ getAuthorization, useGet: vi.fn() }) },
    ResourceClasses: {
      CustomResourceDefinition: { useGet: () => crd.answer },
    },
  },
}));
vi.mock('../dataTable/cells/InstancesCell', () => ({ InstancesCell: () => null }));
vi.mock('../dataTable/cells/StatusCell', () => ({ StatusCell: () => null }));
vi.mock('../dataTable/SelectFilter', () => ({ SelectFilter: () => null }));
vi.mock('../routeLink/RouteLink', () => ({
  RouteLink: ({ params, cluster, children }: any) => (
    <a href="/link" data-cluster={cluster} data-name={params.crName}>
      {children}
    </a>
  ),
}));
vi.mock('../dataTable/DataTable', () => ({
  DataTable: ({ data, columns }: any) => {
    const nameColumn = columns.find((column: any) => column.id === 'name');
    return (
      <ul>
        {(data ?? []).map((row: any) => (
          <li key={row.id} data-row={row.id}>
            {createElement(nameColumn.Cell, { row: { original: row } })}
          </li>
        ))}
      </ul>
    );
  },
}));

import { DefinitionsTable } from './DefinitionsTable';

const row = (cluster: string, name: string, origin: 'cluster' | 'catalog' = 'cluster') =>
  ({ id: `${cluster}/${origin}/${name}`, cluster, name, origin } as any);

const renderTable = (rows: any[]) =>
  render(<DefinitionsTable rows={rows} discoveryByCluster={new Map()} hasKartaCRD />);

const answer = (state: 'allowed' | 'denied' | 'failed') =>
  state === 'failed'
    ? Promise.reject(new Error('503'))
    : Promise.resolve({ status: { allowed: state === 'allowed' } });

beforeEach(() => {
  clustersRef.current = ['west'];
  crd.answer = [{ metadata: { name: 'kartas.run.ai' } }, null];
  permissions.clear();
  getAuthorization.mockReset();
  getAuthorization.mockImplementation((_verb: string, attrs: { name: string }, cluster: string) => {
    const state = permissions.get(`${cluster}/${attrs.name}`) ?? 'denied';
    return state === 'pending' ? new Promise(() => {}) : answer(state);
  });
});

describe('DefinitionsTable name links', () => {
  it('links a Karta the user may get and leaves a Karta they may only list as text', async () => {
    permissions.set('west/readable-karta', 'allowed');
    permissions.set('west/listed-karta', 'denied');

    renderTable([row('west', 'readable-karta'), row('west', 'listed-karta')]);

    expect(await screen.findByRole('link', { name: 'readable-karta' })).toBeTruthy();
    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('link', { name: 'listed-karta' })).toBeNull();
    expect(screen.getByText('listed-karta')).toBeTruthy();
  });

  it('opens the permitted link on its own cluster', async () => {
    permissions.set('west/readable-karta', 'allowed');

    renderTable([row('west', 'readable-karta'), row('west', 'listed-karta')]);

    const link = await screen.findByRole('link', { name: 'readable-karta' });
    expect(link.getAttribute('data-cluster')).toBe('west');
    expect(link.getAttribute('data-name')).toBe('readable-karta');
  });

  it('asks about the named cluster-scoped Karta, on its cluster', async () => {
    permissions.set('west/readable-karta', 'allowed');

    renderTable([row('west', 'readable-karta')]);

    await screen.findByRole('link', { name: 'readable-karta' });
    expect(getAuthorization).toHaveBeenCalledWith('get', { name: 'readable-karta' }, 'west');
  });

  it('keeps the answer of one cluster from standing for the same name on another', async () => {
    clustersRef.current = ['west', 'east'];
    permissions.set('west/shared', 'allowed');
    permissions.set('east/shared', 'denied');

    renderTable([row('west', 'shared'), row('east', 'shared')]);

    const link = await screen.findByRole('link', { name: 'shared' });
    expect(link.getAttribute('data-cluster')).toBe('west');
    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(2));
    expect(screen.getAllByRole('link')).toHaveLength(1);
  });

  it('keeps the name as text until the answer is known', async () => {
    permissions.set('west/slow', 'pending');

    renderTable([row('west', 'slow')]);

    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('slow')).toBeTruthy();
  });

  it('keeps the name as text when the check could not be made', async () => {
    permissions.set('west/unreachable', 'failed');

    renderTable([row('west', 'unreachable')]);

    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('asks once for a Karta however often the table is drawn again', async () => {
    permissions.set('west/readable-karta', 'allowed');
    const rows = [row('west', 'readable-karta')];
    const view = renderTable(rows);
    await screen.findByRole('link', { name: 'readable-karta' });

    await act(async () => {
      view.rerender(
        <DefinitionsTable rows={[...rows]} discoveryByCluster={new Map()} hasKartaCRD />
      );
    });

    expect(getAuthorization).toHaveBeenCalledTimes(1);
  });

  it('does not ask about a catalog definition, which is not a Karta on the cluster', async () => {
    renderTable([row('west', 'built-in', 'catalog')]);

    await act(async () => {});
    expect(getAuthorization).not.toHaveBeenCalled();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('asks again for a failed check when the attempt of its cluster changes, and reports the failure', async () => {
    permissions.set('west/flaky', 'failed');
    const onAccessError = vi.fn();
    const table = (attempts: Map<string, number>) => (
      <DefinitionsTable
        rows={[row('west', 'flaky')]}
        discoveryByCluster={new Map()}
        hasKartaCRD
        crdAttempts={attempts}
        onAccessError={onAccessError}
      />
    );
    const view = render(table(new Map()));
    await waitFor(() => expect(onAccessError).toHaveBeenLastCalledWith('west', expect.any(Error)));
    expect(screen.queryByRole('link')).toBeNull();

    permissions.set('west/flaky', 'allowed');
    view.rerender(table(new Map([['west', 1]])));

    expect(await screen.findByRole('link', { name: 'flaky' })).toBeTruthy();
    await waitFor(() => expect(onAccessError).toHaveBeenLastCalledWith('west', null));
  });

  it('asks nothing and links nothing while the Karta CRD is unreadable', async () => {
    crd.answer = [null, { status: 403 }];
    permissions.set('west/readable-karta', 'allowed');

    renderTable([row('west', 'readable-karta')]);

    await act(async () => {});
    expect(getAuthorization).not.toHaveBeenCalled();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
