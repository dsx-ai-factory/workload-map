// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useWorkloadRows, workloadsTableProps } = vi.hoisted(() => ({
  useWorkloadRows: vi.fn(),
  workloadsTableProps: [] as any[],
}));

vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  SectionBox: ({ title, children }: any) => (
    <div>
      {title}
      {children}
    </div>
  ),
  SectionFilterHeader: ({ title }: any) => (
    <h1>
      {title}
      <span data-testid="namespace-filter" />
    </h1>
  ),
  SectionHeader: ({ title }: any) => <h1>{title}</h1>,
}));
vi.mock('../../hooks/useWorkloadRows/useWorkloadRows', () => ({ useWorkloadRows }));
vi.mock('../../components/workloadsTable/WorkloadsTable', () => ({
  WorkloadsTable: (props: any) => {
    workloadsTableProps.push(props);
    return <div data-testid="table" />;
  },
}));

import { WorkloadsPage } from './WorkloadsPage';

function givenRows(result: Partial<ReturnType<typeof useWorkloadRows>> = {}) {
  useWorkloadRows.mockReturnValue({
    rows: [],
    loading: false,
    error: null,
    engineError: null,
    retryEngine: vi.fn(),
    errorsByKind: {},
    errorsByCluster: {},
    warningsByCluster: {},
    fetchers: null,
    ...result,
  });
}

beforeEach(() => {
  workloadsTableProps.length = 0;
  useWorkloadRows.mockReset();
});

describe('WorkloadsPage', () => {
  it('passes the rows and loading state to the table', () => {
    givenRows({ rows: [{ id: 'local/api', name: 'api' }] as any, loading: false });

    render(<WorkloadsPage />);

    expect(workloadsTableProps.slice(-1)[0]?.rows).toHaveLength(1);
    expect(workloadsTableProps.slice(-1)[0]?.errorMessage).toBeUndefined();
  });

  // Headlamp's Table hides every row whenever errorMessage is set, so only a
  // failure that leaves nothing to show belongs there.
  it('gives the table an error message only when nothing could be fetched', () => {
    givenRows({ rows: null, error: new Error('every cluster unreachable') });

    render(<WorkloadsPage />);

    expect(workloadsTableProps.slice(-1)[0]?.errorMessage).toBe('every cluster unreachable');
  });

  it('replaces the page with the engine error when the engine fails to load', () => {
    givenRows({
      rows: [{ id: 'local/api', name: 'api' }] as any,
      engineError: new Error('wasm load failed'),
      fetchers: <span>fetchers</span>,
      errorsByCluster: { 'cluster-a': new Error('unreachable') },
    });

    render(<WorkloadsPage />);

    // Unmounted, so a retry mounts them fresh and reads the catalog again.
    expect(screen.queryByText('fetchers')).toBeNull();
    expect(screen.queryByText(/Unable to read cluster/)).toBeNull();
    expect(screen.getByText('The Karta engine failed to load')).toBeDefined();
    expect(screen.getByText('wasm load failed')).toBeDefined();
    expect(screen.queryByTestId('table')).toBeNull();
    expect(screen.getByText('Workloads')).toBeDefined();
    expect(screen.queryByTestId('namespace-filter')).toBeNull();
  });

  // Nothing announces that a failed download could now succeed, so the retry
  // has to be askable.
  it('offers a retry on the engine failure', () => {
    const retryEngine = vi.fn();
    givenRows({ engineError: new Error('wasm load failed'), retryEngine });

    render(<WorkloadsPage />);
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));

    expect(retryEngine).toHaveBeenCalledTimes(1);
  });

  it('reports a failing kind beside the table rather than in place of it', () => {
    givenRows({
      rows: [{ id: 'local/api', name: 'api' }] as any,
      errorsByKind: { 'cluster-a/rayjob': new Error('rayjobs is forbidden') },
    });

    render(<WorkloadsPage />);

    expect(screen.getByText(/Unable to list cluster-a\/rayjob/)).toBeDefined();
    expect(screen.getByTestId('table')).toBeDefined();
    expect(workloadsTableProps.slice(-1)[0]?.errorMessage).toBeUndefined();
  });

  // A cluster that still produced rows explains nothing about a kind that
  // failed under it.
  it('reports a kind failure under a cluster that only warned', () => {
    givenRows({
      rows: [{ id: 'cluster-a/api', name: 'api' }] as any,
      warningsByCluster: { 'cluster-a': new Error('kartas forbidden') },
      errorsByKind: { 'cluster-a/rayjob': new Error('rayjobs is forbidden') },
    });

    render(<WorkloadsPage />);

    expect(screen.getByText(/Partial results for cluster cluster-a/)).toBeDefined();
    expect(screen.getByText(/Unable to list cluster-a\/rayjob/)).toBeDefined();
  });

  // An unreachable cluster explains every kind missing under it, so repeating
  // the message per kind would bury the one line that matters.
  it('reports an unreachable cluster once, not once per kind beneath it', () => {
    givenRows({
      rows: [{ id: 'cluster-b/api', name: 'api' }] as any,
      errorsByCluster: { 'cluster-a': new Error('unreachable') },
      errorsByKind: {
        'cluster-a/deployment': new Error('unreachable'),
        'cluster-b/rayjob': new Error('rayjobs is forbidden'),
      },
    });

    render(<WorkloadsPage />);

    expect(screen.getByText(/Unable to read cluster cluster-a/)).toBeDefined();
    expect(screen.queryByText(/cluster-a\/deployment/)).toBeNull();
    // A kind failing on a cluster that is otherwise fine still reports.
    expect(screen.getByText(/Unable to list cluster-b\/rayjob/)).toBeDefined();
  });
});
