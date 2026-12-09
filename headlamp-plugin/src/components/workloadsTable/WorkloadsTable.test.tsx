// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { dataTableProps, clustersRef, fetchedCRDs, seenReadable } = vi.hoisted(() => ({
  dataTableProps: [] as any[],
  seenReadable: [] as string[][],
  fetchedCRDs: [] as string[],
  clustersRef: { current: ['cluster-a'] as string[] },
}));

vi.mock('../../hooks/useClusters/useClusters', () => ({ useClusters: () => clustersRef.current }));
// The Undefined chip's definition link reads the CRD once per cluster, here and not per row.
vi.mock('../../hooks/useKartaAccess/useKartaAccess', () => ({
  useKartaAccess: () => ({ states: new Map(), request: () => undefined }),
}));
// Reports its cluster as readable, as the real one does once the CRD was read.
vi.mock('../definitionName/KartaCRDFetcher', async () => {
  const { useEffect } = await vi.importActual<typeof import('react')>('react');
  return {
    KartaCRDFetcher: ({ cluster, onReadable }: any) => {
      // Once per mount: reporting readable re-renders the table, and a fetcher
      // is mounted per cluster, not per render.
      useEffect(() => {
        fetchedCRDs.push(cluster);
      }, [cluster]);
      useEffect(() => onReadable(cluster, true), [cluster, onReadable]);
      return null;
    },
  };
});
// The name cell pulls in the detail page, which this test does not exercise.
vi.mock('./WorkloadNameLink', () => ({ WorkloadNameLink: () => null }));
// Reads the context the definition links read, so the test sees what they would.
vi.mock('../dataTable/DataTable', async () => {
  const { useContext } = await vi.importActual<typeof import('react')>('react');
  const { KartaCRDContext } = await vi.importActual<
    typeof import('../definitionName/KartaCRDContext')
  >('../definitionName/KartaCRDContext');
  return {
    DataTable: (props: any) => {
      dataTableProps.push(props);
      seenReadable.push([...useContext(KartaCRDContext)].sort());
      return null;
    },
  };
});

import type { WorkloadRow } from '../../hooks/useWorkloadRows/workloadRow.types';
import { WorkloadsTable } from './WorkloadsTable';

// Node 24 exposes its own localStorage, which shadows jsdom's and throws
// unless the process was started with a store file. The real CommonComponents
// pulls in Headlamp's redux store, which reads localStorage at import time
// (plugin/pluginConfigSlice.js), so the stub has to exist before that import.
vi.hoisted(() => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, String(value)),
      removeItem: (key: string) => void storage.delete(key),
      clear: () => storage.clear(),
    },
  });
});

beforeEach(() => {
  dataTableProps.length = 0;
  fetchedCRDs.length = 0;
  seenReadable.length = 0;
  clustersRef.current = ['cluster-a'];
});

describe('WorkloadsTable', () => {
  it('reads the Karta CRD once per selected cluster, however many rows there are', () => {
    clustersRef.current = ['cluster-a', 'cluster-b'];
    const rows = ['a', 'b', 'c'].map(
      name => ({ id: name, name, cluster: 'cluster-a' } as WorkloadRow)
    );

    render(<WorkloadsTable rows={rows} loading={false} />);

    // Not deduplicated: a fetcher per row, or two per cluster, would show here.
    expect(fetchedCRDs).toEqual(['cluster-a', 'cluster-b']);
  });

  // The links in the cells decide whether to render from this set, so a table
  // that read the CRD but did not hand it on would never show one.
  it('hands the clusters whose CRD could be read to the definition links', () => {
    clustersRef.current = ['cluster-a', 'cluster-b'];

    render(<WorkloadsTable rows={[]} loading={false} />);

    expect(seenReadable.slice(-1)[0]).toEqual(['cluster-a', 'cluster-b']);
  });

  // The age accessor is negated, so ascending is newest first. Sorting it
  // descending would open the table on the oldest workload.
  it('opens sorted newest first', () => {
    render(<WorkloadsTable rows={[]} loading={false} />);

    expect(dataTableProps.slice(-1)[0]?.initialSortColumnId).toBe('age');
    expect(dataTableProps.slice(-1)[0]?.initialSortDesc).toBe(false);
  });

  // Cells are keyed by row id, and the default id is the position: when a row
  // above one with an open tooltip disappears, the tooltip would move to the
  // row that took its place.
  it('identifies each row by the workload it shows, not by its position', () => {
    render(<WorkloadsTable rows={[]} loading={false} />);

    const getRowId = dataTableProps.slice(-1)[0]?.getRowId;
    expect(getRowId({ id: 'cluster-a/team/build', name: 'build' })).toBe('cluster-a/team/build');
    expect(getRowId({ id: 'cluster-a/team/serve', name: 'serve' })).toBe('cluster-a/team/serve');
  });

  it('shows the cluster column only when more than one cluster is selected', () => {
    render(<WorkloadsTable rows={[]} loading={false} />);
    expect(dataTableProps.slice(-1)[0]?.columns.some((c: any) => c.id === 'cluster')).toBe(false);

    clustersRef.current = ['cluster-a', 'cluster-b'];
    render(<WorkloadsTable rows={[]} loading={false} />);
    expect(dataTableProps.slice(-1)[0]?.columns.some((c: any) => c.id === 'cluster')).toBe(true);
  });
});
