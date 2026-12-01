// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useDefinitionRows, tableProps } = vi.hoisted(() => ({
  useDefinitionRows: vi.fn(),
  tableProps: [] as any[],
}));

vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  SectionBox: ({ children }: any) => <div>{children}</div>,
  SectionHeader: () => null,
}));
vi.mock('../../hooks/useDefinitionRows/useDefinitionRows', () => ({ useDefinitionRows }));
vi.mock('../../components/definitions/DefinitionsTable', () => ({
  DefinitionsTable: (props: any) => {
    tableProps.push(props);
    return <div>table</div>;
  },
}));

import { DefinitionsPage } from './DefinitionsPage';

const result = (overrides: object = {}) => ({
  rows: [],
  loading: false,
  failures: [],
  discoveryByCluster: {},
  hasKartaCRD: true,
  retry: vi.fn(),
  reportInstancesError: vi.fn(),
  fetchers: <span>fetchers</span>,
  ...overrides,
});

beforeEach(() => {
  useDefinitionRows.mockReset();
  tableProps.length = 0;
});

describe('DefinitionsPage', () => {
  it('renders the fetchers and hands the table what the hook decided', () => {
    useDefinitionRows.mockReturnValue(result({ hasKartaCRD: false }));
    render(<DefinitionsPage />);
    expect(screen.getByText('fetchers')).toBeTruthy();
    expect(screen.getByText('table')).toBeTruthy();
    expect(tableProps[0]).toMatchObject({ hasKartaCRD: false });
    expect(tableProps[0].onInstancesError).toBe(
      useDefinitionRows.mock.results[0].value.reportInstancesError
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says the definitions come from the embedded catalog when no cluster has the CRD', () => {
    useDefinitionRows.mockReturnValue(result({ hasKartaCRD: false }));
    render(<DefinitionsPage />);
    expect(screen.getByText('Showing definitions from the embedded catalog')).toBeTruthy();
  });

  it('does not say it while a cluster has the CRD, where Origin tells the sources apart', () => {
    useDefinitionRows.mockReturnValue(result({ hasKartaCRD: true }));
    render(<DefinitionsPage />);
    expect(screen.queryByText(/embedded catalog/)).toBeNull();
  });

  it('keeps the catalog line beside the failure alerts, not instead of them', () => {
    useDefinitionRows.mockReturnValue(
      result({
        hasKartaCRD: false,
        failures: [{ cluster: 'a', scope: 'instances', error: new Error('apis down') }],
      })
    );
    render(<DefinitionsPage />);
    expect(screen.getByText('Showing definitions from the embedded catalog')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('apis down');
  });

  it('shows an error per failed cluster beside the table, with Retry', () => {
    const retry = vi.fn();
    useDefinitionRows.mockReturnValue(
      result({
        retry,
        failures: [
          { cluster: 'a', scope: 'definitions', error: new Error('engine failed') },
          { cluster: 'b', scope: 'definitions', error: new Error('denied') },
        ],
      })
    );
    render(<DefinitionsPage />);
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(2);
    expect(alerts[0].textContent).toContain('cluster a: engine failed');
    expect(alerts[1].textContent).toContain('cluster b: denied');
    expect(screen.getByText('table')).toBeTruthy();

    expect(alerts[0].textContent).toContain('Partial results for cluster a');
    expect(screen.getAllByText('Retry')).toHaveLength(1);
    fireEvent.click(screen.getByText('Retry'));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('offers Retry for a discovery failure that sits beside a refused definitions list', () => {
    const refused = Object.assign(new Error('forbidden'), { status: 403 });
    useDefinitionRows.mockReturnValue(
      result({
        failures: [
          { cluster: 'a', scope: 'definitions', error: refused },
          { cluster: 'a', scope: 'instances', error: new Error('apis down') },
        ],
      })
    );
    render(<DefinitionsPage />);
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(2);
    expect(alerts[0].textContent).toContain('Not allowed to list definitions for cluster a');
    expect(alerts[1].textContent).toContain('Unable to count instances on cluster a: apis down');
    expect(screen.getAllByText('Retry')).toHaveLength(1);
  });

  it('shows both failures of one cluster, without a duplicate key', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    useDefinitionRows.mockReturnValue(
      result({
        failures: [
          { cluster: 'a', scope: 'definitions', error: new Error('engine failed') },
          { cluster: 'a', scope: 'instances', error: new Error('apis down') },
        ],
      })
    );
    render(<DefinitionsPage />);
    expect(screen.getAllByRole('alert')).toHaveLength(2);
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('words a discovery failure as an instances problem, not a definitions one', () => {
    useDefinitionRows.mockReturnValue(
      result({ failures: [{ cluster: 'a', scope: 'instances', error: new Error('apis down') }] })
    );
    render(<DefinitionsPage />);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Unable to count instances on cluster a: apis down');
    expect(alert.textContent).not.toContain('load definitions');
    expect(screen.getByText('Retry')).toBeTruthy();
  });

  it('shows a forbidden list as information without Retry, which cannot fix it', () => {
    const forbidden = Object.assign(new Error('cannot list kartas'), { status: 403 });
    useDefinitionRows.mockReturnValue(
      result({ failures: [{ cluster: 'a', scope: 'definitions', error: forbidden }] })
    );
    render(<DefinitionsPage />);
    const alert = screen.getByRole('alert');
    expect(alert.className).toMatch(/Info/);
    expect(alert.textContent).toContain('Not allowed to list definitions for cluster a');
    expect(screen.queryByText('Retry')).toBeNull();
  });

  it('words a refused count as information too, and a failed one as a warning', () => {
    const forbidden = Object.assign(new Error('no discovery'), { status: 403 });
    useDefinitionRows.mockReturnValue(
      result({ failures: [{ cluster: 'a', scope: 'instances', error: forbidden }] })
    );
    const { unmount } = render(<DefinitionsPage />);
    expect(screen.getByRole('alert').textContent).toContain(
      'Not allowed to count instances on cluster a: no discovery'
    );
    unmount();

    useDefinitionRows.mockReturnValue(
      result({ failures: [{ cluster: 'a', scope: 'instances', error: new Error('apis down') }] })
    );
    render(<DefinitionsPage />);
    expect(screen.getByRole('alert').textContent).toContain(
      'Unable to count instances on cluster a: apis down'
    );
  });

  it('shows any other failure as a warning with Retry, since rows may still show', () => {
    useDefinitionRows.mockReturnValue(
      result({ failures: [{ cluster: 'a', scope: 'definitions', error: new Error('boom') }] })
    );
    render(<DefinitionsPage />);
    const alert = screen.getByRole('alert');
    expect(alert.className).toMatch(/Warning/);
    expect(alert.className).not.toMatch(/Error/);
    expect(alert.textContent).toContain('Partial results for cluster a: boom');
    expect(screen.getByText('Retry')).toBeTruthy();
  });
});
