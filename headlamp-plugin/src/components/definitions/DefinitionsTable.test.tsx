// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, render } from '@testing-library/react';
import { useContext, useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { clustersRef, tableProps, seenDiscovery, seenRows, seenCRDs, fetcherProps, fetcherMounts } =
  vi.hoisted(() => ({
    clustersRef: { current: ['a'] as string[] },
    tableProps: [] as any[],
    seenDiscovery: [] as any[],
    seenRows: [] as any[],
    seenCRDs: [] as any[],
    fetcherProps: [] as any[],
    fetcherMounts: [] as string[],
  }));

vi.mock('../../hooks/useClusters/useClusters', () => ({ useClusters: () => clustersRef.current }));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({ DateLabel: () => null }));
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { crd: { makeCustomResourceClass: vi.fn() } },
}));
vi.mock('../dataTable/cells/InstancesCell', () => ({ InstancesCell: () => null }));
vi.mock('../dataTable/cells/StatusCell', () => ({ StatusCell: () => null }));
vi.mock('../dataTable/SelectFilter', () => ({ SelectFilter: () => null }));
vi.mock('../dataTable/DataTable', () => ({
  DataTable: (props: any) => {
    tableProps.push(props);
    // What a cell inside the real table would read.
    seenDiscovery.push(useContext(DiscoveryContext));
    seenRows.push(useContext(DefinitionRowsContext));
    seenCRDs.push(useContext(KartaCRDContext));
    return null;
  },
}));
vi.mock('../definitionName/KartaCRDFetcher', () => ({
  KartaCRDFetcher: (props: any) => {
    fetcherProps.push(props);
    useEffect(() => {
      fetcherMounts.push(props.cluster);
    }, []);
    return null;
  },
}));

import { KartaCRDContext } from '../definitionName/KartaCRDContext';
import { DefinitionRowsContext } from './DefinitionRowsContext';
import { DefinitionsTable } from './DefinitionsTable';
import { DiscoveryContext } from './DiscoveryContext';

const columnIds = () => tableProps[tableProps.length - 1].columns.map((c: any) => c.id);

beforeEach(() => {
  tableProps.length = 0;
  seenDiscovery.length = 0;
  seenRows.length = 0;
  seenCRDs.length = 0;
  fetcherProps.length = 0;
  fetcherMounts.length = 0;
  clustersRef.current = ['a'];
});

describe('DefinitionsTable', () => {
  it('shows the cluster column only when several clusters are selected', () => {
    const { rerender } = render(
      <DefinitionsTable rows={[]} discoveryByCluster={new Map()} hasKartaCRD />
    );
    expect(columnIds()).not.toContain('cluster');

    clustersRef.current = ['a', 'b'];
    rerender(<DefinitionsTable rows={[]} discoveryByCluster={new Map()} hasKartaCRD />);
    expect(columnIds().slice(0, 2)).toEqual(['name', 'cluster']);
  });

  it('asks for a cluster instead of claiming there are no definitions', () => {
    clustersRef.current = [];
    render(<DefinitionsTable rows={[]} discoveryByCluster={new Map()} hasKartaCRD />);
    expect(tableProps[tableProps.length - 1].emptyMessage).toBe(
      'Select a cluster to list definitions.'
    );
  });

  it('says there are no definitions when a cluster is selected and none came back', () => {
    clustersRef.current = ['a'];
    render(<DefinitionsTable rows={[]} discoveryByCluster={new Map()} hasKartaCRD />);
    expect(tableProps[tableProps.length - 1].emptyMessage).toBe('No definitions found.');
  });

  it('gives the cells of the table the discovery of every cluster', () => {
    const discovery = new Map([['a', { served: new Map(), loading: false } as any]]);
    render(<DefinitionsTable rows={[]} discoveryByCluster={discovery} hasKartaCRD />);
    expect(seenDiscovery[seenDiscovery.length - 1]).toBe(discovery);
  });

  it('gives the cells the current row of every definition by its id', () => {
    const first = { id: 'a/cluster/x' } as any;
    const second = { id: 'a/catalog/y' } as any;
    const { rerender } = render(
      <DefinitionsTable rows={[first, second]} discoveryByCluster={new Map()} hasKartaCRD />
    );
    const seen = () => seenRows[seenRows.length - 1] as Map<string, unknown>;
    expect(seen().get('a/cluster/x')).toBe(first);
    expect(seen().get('a/catalog/y')).toBe(second);

    const updated = { id: 'a/cluster/x', changed: true } as any;
    rerender(<DefinitionsTable rows={[updated]} discoveryByCluster={new Map()} hasKartaCRD />);
    expect(seen().get('a/cluster/x')).toBe(updated);
    expect(seen().has('a/catalog/y')).toBe(false);
  });

  it('keys each row by its id, so a cell stays with the definition it shows', () => {
    render(<DefinitionsTable rows={[]} discoveryByCluster={new Map()} hasKartaCRD />);
    const { getRowId } = tableProps[tableProps.length - 1];
    expect(getRowId({ id: 'c1/cluster/jobset' })).toBe('c1/cluster/jobset');
  });

  it('hands the table its rows, state and defaults', () => {
    const rows = [{ id: 'r' } as any];
    render(<DefinitionsTable rows={rows} discoveryByCluster={new Map()} hasKartaCRD loading />);
    expect(tableProps[tableProps.length - 1]).toMatchObject({
      id: 'workload-map-definitions',
      data: rows,
      loading: true,
      initialSortColumnId: 'name',
      initialSortDesc: false,
    });
  });
  // One read of the Karta CRD per cluster, however many rows the table has.
  it('reads the Karta CRD once for each selected cluster', () => {
    clustersRef.current = ['a', 'b'];

    render(<DefinitionsTable rows={[]} discoveryByCluster={new Map()} hasKartaCRD />);

    expect([...new Set(fetcherProps.map(props => props.cluster))].sort()).toEqual(['a', 'b']);
  });

  it('hands the cells the clusters whose Karta CRD was read', () => {
    clustersRef.current = ['a', 'b'];
    render(<DefinitionsTable rows={[]} discoveryByCluster={new Map()} hasKartaCRD />);
    const report = fetcherProps[0].onReadable;
    expect([...seenCRDs[seenCRDs.length - 1]]).toEqual([]);

    act(() => report('a', true));
    expect([...seenCRDs[seenCRDs.length - 1]]).toEqual(['a']);

    act(() => report('b', true));
    expect([...seenCRDs[seenCRDs.length - 1]].sort()).toEqual(['a', 'b']);

    act(() => report('a', false));
    expect([...seenCRDs[seenCRDs.length - 1]]).toEqual(['b']);
  });

  it('reads the CRD of a cluster again, and only that one, when its attempt changes', () => {
    clustersRef.current = ['a', 'b'];
    const table = (attempts: Map<string, number>) => (
      <DefinitionsTable
        rows={[]}
        discoveryByCluster={new Map()}
        hasKartaCRD
        crdAttempts={attempts}
      />
    );
    const { rerender } = render(table(new Map()));
    expect(fetcherMounts.sort()).toEqual(['a', 'b']);

    rerender(table(new Map([['b', 1]])));

    expect(fetcherMounts.sort()).toEqual(['a', 'b', 'b']);
  });

  it('hands each fetcher the reporter of CRD faults', () => {
    const onCRDError = vi.fn();
    render(
      <DefinitionsTable
        rows={[]}
        discoveryByCluster={new Map()}
        hasKartaCRD
        onCRDError={onCRDError}
      />
    );

    expect(fetcherProps[0].onError).toBe(onCRDError);
  });
});
