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
    kindFailures: [],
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

  // The table owns the kind failures, so its filters cannot hide them. The
  // page only hands them over.
  it('hands the kind failures to the table beside the rows, not in place of them', () => {
    const failure = {
      key: 'cluster-a/ray.io/v1, Kind=RayJob',
      cluster: 'cluster-a',
      kind: 'RayJob',
      apiVersion: 'ray.io/v1',
      message: 'rayjobs is forbidden',
    };
    givenRows({ rows: [{ id: 'local/api', name: 'api' }] as any, kindFailures: [failure] });

    render(<WorkloadsPage />);

    expect(workloadsTableProps.slice(-1)[0]?.kindFailures).toEqual([failure]);
    expect(workloadsTableProps.slice(-1)[0]?.errorMessage).toBeUndefined();
  });

  it('hands the table no failures when every kind listed', () => {
    givenRows({ rows: [] });

    render(<WorkloadsPage />);

    expect(workloadsTableProps.slice(-1)[0]?.kindFailures).toEqual([]);
    expect(workloadsTableProps.slice(-1)[0]?.hasClusterFailure).toBe(false);
  });

  it('reports every unreachable cluster in one error alert and counts them for the table', () => {
    givenRows({
      rows: [],
      error: new Error('unreachable'),
      errorsByCluster: {
        'cluster-a': new Error('unreachable'),
        'cluster-b': new Error('timed out'),
      },
    });

    render(<WorkloadsPage />);

    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toContain('Unable to read cluster cluster-a: unreachable');
    expect(alerts[0].textContent).toContain('Unable to read cluster cluster-b: timed out');
    expect(alerts[0].className).toContain('MuiAlert-standardError');
    expect(workloadsTableProps.slice(-1)[0]?.hasClusterFailure).toBe(true);
  });

  it('keeps a failed cluster a warning while another cluster still returns rows', () => {
    givenRows({
      rows: [{ id: 'cluster-a/api', name: 'api' }] as any,
      errorsByCluster: { 'cluster-b': new Error('unreachable') },
    });

    render(<WorkloadsPage />);

    const alert = screen.getByText(/Unable to read cluster cluster-b/).closest('[role="alert"]');
    expect(alert?.className).toContain('MuiAlert-standardWarning');
  });

  it('reports a cluster that only warned apart from one that failed', () => {
    givenRows({
      rows: [{ id: 'cluster-a/api', name: 'api' }] as any,
      warningsByCluster: { 'cluster-a': new Error('kartas forbidden') },
      errorsByCluster: { 'cluster-b': new Error('unreachable') },
    });

    render(<WorkloadsPage />);

    const partial = screen
      .getByText(/Partial results for cluster cluster-a/)
      .closest('[role="alert"]');
    const failed = screen.getByText(/Unable to read cluster cluster-b/).closest('[role="alert"]');
    expect(partial?.className).toContain('MuiAlert-standardWarning');
    expect(failed?.className).toContain('MuiAlert-standardWarning');
    expect(workloadsTableProps.slice(-1)[0]?.hasClusterFailure).toBe(true);
  });

  // Rows are all there is to show, so a warning is no failure to the table.
  it('shows only a warning alert when a cluster produced rows despite a failure', () => {
    givenRows({
      rows: [{ id: 'cluster-a/api', name: 'api' }] as any,
      warningsByCluster: { 'cluster-a': new Error('kartas forbidden') },
    });

    render(<WorkloadsPage />);

    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].className).toContain('MuiAlert-standardWarning');
    expect(workloadsTableProps.slice(-1)[0]?.hasClusterFailure).toBe(false);
  });
});
