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

import type { KindFailure } from '../../hooks/useWorkloadRows/useWorkloadRows';
import type { WorkloadRow } from '../../hooks/useWorkloadRows/workloadRow.types';
import { WorkloadsTable } from './WorkloadsTable';

function failure(overrides: Partial<KindFailure> = {}): KindFailure {
  return {
    key: 'cluster-a/ray.io/v1, Kind=RayJob',
    cluster: 'cluster-a',
    kind: 'RayJob',
    apiVersion: 'ray.io/v1',
    message: 'rayjobs is forbidden',
    ...overrides,
  };
}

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

  // A kind that failed to list is not a kind with nothing running.
  it('says kinds or clusters failed instead of reporting no workloads', () => {
    render(<WorkloadsTable rows={[]} kindFailures={[failure()]} />);

    expect(dataTableProps.slice(-1)[0].emptyMessage).toBe(
      'No workloads to show: some kinds or clusters failed to load.'
    );
  });

  it('says so for a failed cluster that has no kind failure beneath it', () => {
    render(<WorkloadsTable rows={[]} hasClusterFailure />);

    expect(dataTableProps.slice(-1)[0].emptyMessage).toBe(
      'No workloads to show: some kinds or clusters failed to load.'
    );
  });

  it('reports no workloads found when every kind listed', () => {
    const { queryByRole } = render(<WorkloadsTable rows={[]} />);

    expect(dataTableProps.slice(-1)[0].emptyMessage).toBe('No workloads found.');
    expect(queryByRole('alert')).toBeNull();
  });

  // Reported with the table even when other kinds have rows, so a failed kind
  // is not read as a kind with none.
  it('lists each failed kind by name, group and cluster beside the rows', () => {
    const { getByRole } = render(
      <WorkloadsTable
        rows={[{ id: 'cluster-a/api', name: 'api' } as WorkloadRow]}
        kindFailures={[failure(), failure({ key: 'k2', kind: 'Pod', apiVersion: 'v1' })]}
      />
    );

    const alert = getByRole('alert');
    expect(alert.textContent).toContain('2 kinds failed to load.');
    expect(alert.textContent).toContain(
      'Unable to list RayJob (ray.io/v1) on cluster-a: rayjobs is forbidden.'
    );
    expect(alert.textContent).toContain('Unable to list Pod (v1) on cluster-a');
    expect(alert.querySelectorAll('li')).toHaveLength(2);
  });

  it('shows the failed kinds as a warning while other kinds still have rows', () => {
    const { getByRole } = render(
      <WorkloadsTable
        rows={[{ id: 'cluster-a/api', name: 'api' } as WorkloadRow]}
        kindFailures={[failure()]}
      />
    );

    expect(getByRole('alert').className).toContain('MuiAlert-standardWarning');
  });

  it('shows the failed kinds as an error when there are no rows to show', () => {
    const { getByRole } = render(<WorkloadsTable rows={[]} kindFailures={[failure()]} />);

    expect(getByRole('alert').className).toContain('MuiAlert-standardError');
  });

  it('says one kind in the singular and leaves the group out when there is none', () => {
    const { getByRole } = render(
      <WorkloadsTable rows={[]} kindFailures={[failure({ kind: 'broken', apiVersion: '' })]} />
    );

    expect(getByRole('alert').textContent).toContain('1 kind failed to load.');
    expect(getByRole('alert').textContent).toContain('Unable to list broken on cluster-a');
    expect(getByRole('alert').textContent).not.toContain('()');
  });

  it('ends a failure message with one period', () => {
    const { getByRole } = render(
      <WorkloadsTable rows={[]} kindFailures={[failure({ message: 'the server is gone.' })]} />
    );

    expect(getByRole('alert').textContent).toContain('the server is gone.');
    expect(getByRole('alert').textContent).not.toContain('..');
  });

  it('keeps a message that ends in a question mark, exclamation mark or ellipsis as is', () => {
    const { getByRole } = render(
      <WorkloadsTable
        rows={[]}
        kindFailures={[
          failure({ key: 'a', message: 'gone!' }),
          failure({ key: 'b', message: 'really?' }),
          failure({ key: 'c', message: 'timed out after 30s...' }),
        ]}
      />
    );

    const text = getByRole('alert').textContent;
    expect(text).toContain('on cluster-a: gone!');
    expect(text).toContain('on cluster-a: really?');
    expect(text).toContain('on cluster-a: timed out after 30s...');
    expect(text).not.toContain('gone!.');
    expect(text).not.toContain('really?.');
    expect(text).not.toContain('30s....');
  });

  it('adds a period after a message that ends in none', () => {
    const { getByRole } = render(
      <WorkloadsTable rows={[]} kindFailures={[failure({ message: 'gone' })]} />
    );

    expect(getByRole('alert').textContent).toContain('on cluster-a: gone.');
  });

  it('names an unknown error when the message is empty', () => {
    const { getByRole } = render(
      <WorkloadsTable rows={[]} kindFailures={[failure({ message: '' })]} />
    );

    expect(getByRole('alert').textContent).toContain('on cluster-a: unknown error.');
  });

  it('flags a not-Ready definition on its own failure, with or without a reason', () => {
    const { getByRole, rerender } = render(
      <WorkloadsTable rows={[]} kindFailures={[failure({ notReadyReason: 'InvalidSpec' })]} />
    );
    expect(getByRole('alert').textContent).toContain('Definition not Ready: InvalidSpec.');

    rerender(<WorkloadsTable rows={[]} kindFailures={[failure({ notReadyReason: '' })]} />);
    expect(getByRole('alert').textContent).toContain('Definition not Ready.');
    expect(getByRole('alert').textContent).not.toContain('Ready:');
  });

  // Said once, not once per failure, so an operator outage stays short.
  it('names the operator once however many failures share a not-Ready definition', () => {
    const { getByRole } = render(
      <WorkloadsTable
        rows={[]}
        kindFailures={[
          failure({ notReadyReason: 'InvalidSpec' }),
          failure({ key: 'k2', kind: 'Pod', apiVersion: 'v1', notReadyReason: 'InvalidSpec' }),
        ]}
      />
    );

    const text = getByRole('alert').textContent ?? '';
    expect(text.split('operator may be at fault')).toHaveLength(2);
  });

  it('does not blame the operator when none reported a problem', () => {
    const { getByRole } = render(<WorkloadsTable rows={[]} kindFailures={[failure()]} />);

    expect(getByRole('alert').textContent).not.toContain('operator');
    expect(getByRole('alert').textContent).not.toContain('Not Ready');
  });

  // The list scrolls inside the alert instead of pushing the grid down.
  it('caps the height of the failure list', () => {
    const { getByRole } = render(<WorkloadsTable rows={[]} kindFailures={[failure()]} />);

    const list = getByRole('alert').querySelector('ul') as HTMLElement;
    expect(list.style.maxHeight).toBe('160px');
    expect(list.style.overflowY).toBe('auto');
  });
});
