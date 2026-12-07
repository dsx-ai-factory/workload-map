// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MaterialReactTable, useMaterialReactTable } from 'material-react-table';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { instancesProps, statusCellProps, dateLabelProps } = vi.hoisted(() => ({
  instancesProps: [] as any[],
  statusCellProps: [] as any[],
  dateLabelProps: [] as any[],
}));

vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  DateLabel: (props: any) => {
    dateLabelProps.push(props);
    return null;
  },
}));
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { crd: { makeCustomResourceClass: vi.fn() } },
}));
vi.mock('../dataTable/cells/InstancesCell', () => ({
  InstancesCell: (props: any) => {
    instancesProps.push(props);
    return null;
  },
}));
vi.mock('../dataTable/cells/StatusCell', () => ({
  StatusCell: (props: any) => {
    statusCellProps.push(props);
    return null;
  },
}));
vi.mock('../dataTable/SelectFilter', () => ({ SelectFilter: () => null }));
vi.mock('../definitionName/DefinitionNameLink', () => ({
  DefinitionNameLink: ({ cluster, name }: any) =>
    createElement('a', { 'data-cluster': cluster }, name),
}));

import { servedKindKey } from '../../hooks/useServedKinds/useServedKinds';
import { TextFilter } from '../dataTable/TextFilter';
import { buildDefinitionColumns } from './columns';
import { DefinitionRowsContext } from './DefinitionRowsContext';
import { DiscoveryContext } from './DiscoveryContext';

const ids = (hasKartaCRD: boolean, showCluster: boolean) =>
  buildDefinitionColumns({ hasKartaCRD, showCluster }).map(c => c.id);

describe('buildDefinitionColumns', () => {
  it('keeps one fixed order for every combination of the optional columns', () => {
    const rest = ['kind', 'components', 'instances'];
    expect(ids(true, true)).toEqual(['name', 'cluster', 'origin', ...rest, 'ready', 'age']);
    expect(ids(true, false)).toEqual(['name', 'origin', ...rest, 'ready', 'age']);
    expect(ids(false, true)).toEqual(['name', 'cluster', ...rest, 'age']);
    expect(ids(false, false)).toEqual(['name', ...rest, 'age']);
  });

  it('puts the cluster right after the name, before the origin', () => {
    expect(ids(true, true).slice(0, 3)).toEqual(['name', 'cluster', 'origin']);
    expect(ids(true, true)).not.toContain('status');
  });

  it('leaves out the cluster column unless several clusters are shown', () => {
    expect(ids(true, false)).not.toContain('cluster');
  });

  it('leaves out the origin column when asked', () => {
    expect(ids(false, true)).not.toContain('origin');
  });

  it('leaves out the ready column with them, since catalog rows have no condition', () => {
    expect(ids(false, true)).not.toContain('ready');
    expect(ids(false, false)).not.toContain('ready');
    expect(ids(true, false)).toContain('ready');
  });
});

describe('name column', () => {
  const nameColumn = () =>
    buildDefinitionColumns({ hasKartaCRD: true, showCluster: false }).find(c => c.id === 'name')!;
  const renderName = (original: any) => {
    const column = nameColumn();
    return render(createElement('div', null, column.Cell!({ row: { original } } as any) as any))
      .container;
  };

  // The cell only changes how the name is shown: sorting and filtering still
  // work on the plain name, so a link in the cell cannot change them.
  it('still sorts and filters on the plain name', () => {
    const column = nameColumn();
    expect(column.accessorFn!({ name: 'alpha', origin: 'cluster' } as any)).toBe('alpha');
    expect(column.Filter).toBe(TextFilter);
  });

  it('links a cluster definition to its Karta CR', () => {
    const link = renderName({ origin: 'cluster', cluster: 'c1', name: 'alpha' }).querySelector('a');
    expect(link?.textContent).toBe('alpha');
    expect(link?.getAttribute('data-cluster')).toBe('c1');
  });

  // Catalog definitions are not CRs on the cluster, so there is no page to open.
  it('leaves a catalog definition as plain text', () => {
    const container = renderName({ origin: 'catalog', cluster: 'c1', name: 'alpha' });
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toBe('alpha');
  });
});

describe('instances column', () => {
  const kind = { group: 'x', version: 'v1', kind: 'Foo' };
  const row = (over: Record<string, unknown> = {}) =>
    ({
      cluster: 'c1',
      kind,
      status: 'active',
      ...over,
    } as any);

  const renderCell = (discovery: Record<string, any> | undefined, original: any) => {
    const column = buildDefinitionColumns({ hasKartaCRD: true, showCluster: false }).find(
      c => c.id === 'instances'
    )!;
    render(
      createElement(
        DiscoveryContext.Provider,
        { value: new Map(discovery ? [['c1', discovery as any]] : []) },
        column.Cell!({ row: { original } } as any) as any
      )
    );
    return instancesProps[instancesProps.length - 1];
  };
  const done = {
    served: new Map(),
    failedGroupVersions: new Set(),
    answeredGroupVersions: new Set(['x/v1']),
    loading: false,
    error: null,
  };

  beforeEach(() => {
    instancesProps.length = 0;
  });

  it('gives the cell its cluster and kind', () => {
    const props = renderCell(done, row());
    expect(props).toMatchObject({ cluster: 'c1', kind });
  });

  // The decision itself is tested on kindDiscovery; these check the column asks
  // it about this row's cluster and kind and hands the answer to the cell.
  it("hands the cell what discovery says about this row's cluster and kind", () => {
    const entry = { plural: 'foos', namespaced: true };
    const served = new Map([[servedKindKey('x', 'v1', 'Foo'), entry]]);
    expect(renderCell({ ...done, served }, row()).discovery).toEqual({
      phase: 'served',
      served: entry,
    });
  });

  it('hands over the entry of this exact group, version and kind', () => {
    const entry = { plural: 'foos', namespaced: true };
    const others = { plural: 'wrong', namespaced: false };
    const served = new Map([
      [servedKindKey('x', 'v1', 'Foo'), entry],
      // Keys a lookup built without the group, or with another version, would hit.
      [servedKindKey('', 'v1', 'Foo'), others],
      [servedKindKey('x', 'v2', 'Foo'), others],
    ]);
    expect(renderCell({ ...done, served }, row()).discovery).toEqual({
      phase: 'served',
      served: entry,
    });
  });

  it('reports a kind discovery did not list as missing', () => {
    expect(renderCell(done, row()).discovery).toEqual({ phase: 'missing' });
  });

  it('reports a failed discovery, and one it has not heard from as loading', () => {
    expect(renderCell({ ...done, error: new Error('boom') }, row()).discovery).toEqual({
      phase: 'failed',
      forbidden: false,
    });
    expect(renderCell(undefined, row()).discovery).toEqual({ phase: 'loading' });
  });

  it("uses the discovery of the row's own cluster", () => {
    const column = buildDefinitionColumns({ hasKartaCRD: true, showCluster: false }).find(
      c => c.id === 'instances'
    )!;
    render(
      createElement(
        DiscoveryContext.Provider,
        { value: new Map([['other', { ...done, error: new Error('boom') } as any]]) },
        column.Cell!({ row: { original: row() } } as any) as any
      )
    );
    expect(instancesProps[instancesProps.length - 1].discovery).toEqual({ phase: 'loading' });
  });

  it('follows discovery as it changes, for a cell element that is not rebuilt', () => {
    const column = buildDefinitionColumns({ hasKartaCRD: true, showCluster: false }).find(
      c => c.id === 'instances'
    )!;
    // The same element on both renders, as a memoised table keeps it.
    const cell = column.Cell!({ row: { original: row() } } as any) as any;
    const view = (value: any) => createElement(DiscoveryContext.Provider, { value }, cell);
    const { rerender } = render(view(new Map()));
    expect(instancesProps[instancesProps.length - 1].discovery).toEqual({ phase: 'loading' });

    rerender(view(new Map([['c1', done as any]])));
    expect(instancesProps[instancesProps.length - 1].discovery).toEqual({ phase: 'missing' });
  });

  it('reads the discovery of a cluster named after an inherited object property as absent', () => {
    const column = buildDefinitionColumns({ hasKartaCRD: true, showCluster: false }).find(
      c => c.id === 'instances'
    )!;
    render(
      createElement(
        DiscoveryContext.Provider,
        { value: new Map() },
        column.Cell!({ row: { original: row({ cluster: 'constructor' }) } } as any) as any
      )
    );
    expect(instancesProps[instancesProps.length - 1].discovery).toEqual({ phase: 'loading' });
  });

  it('uses the row key as its accessor value, so a memoised table re-renders the cell with it', () => {
    const column = buildDefinitionColumns({ hasKartaCRD: true, showCluster: false }).find(
      c => c.id === 'instances'
    )!;
    expect(column.accessorFn!(row({ instancesKey: 'c1/x/v1/Foo/active/' }) as any)).toBe(
      'c1/x/v1/Foo/active/'
    );
  });

  it('does not count an overridden definition, and says where its count is', () => {
    renderCell(done, row({ status: 'inactive', inactiveReason: 'overridden' }));
    expect(instancesProps).toHaveLength(0);
    const note = screen.getByRole('button', {
      name: 'Not counted',
      description: /counted on the definition that overrides this one/i,
    });
    expect(note.textContent).toBe('');
    expect(note.getAttribute('tabindex')).toBe('0');
  });

  it('waits while the status is pending', () => {
    renderCell(done, row({ status: 'pending' }));
    expect(instancesProps).toHaveLength(0);
    expect(screen.getByLabelText('loading').getAttribute('title')).toMatch(
      /definitions installed in the cluster/
    );
  });

  it('has nothing to count for a definition without a kind', () => {
    renderCell(done, row({ kind: null }));
    expect(instancesProps).toHaveLength(0);
    expect(screen.getByText('-')).toBeTruthy();
  });
});

describe('ready and age columns in a table', () => {
  const rows = [
    {
      name: 'catalog',
      status: 'active',
      ready: { state: 'not-applicable' },
      creationTimestamp: '',
    },
    {
      name: 'fine',
      status: 'active',
      ready: { state: 'ready' },
      creationTimestamp: '2026-01-03T00:00:00Z',
    },
    {
      name: 'broken',
      status: 'ambiguous',
      ready: { state: 'not-ready' },
      creationTimestamp: '2026-01-01T00:00:00Z',
    },
    {
      name: 'waiting',
      status: 'inactive',
      ready: { state: 'stale' },
      creationTimestamp: '2026-01-02T00:00:00Z',
    },
    {
      name: 'silent',
      status: 'active',
      ready: { state: 'unknown' },
      creationTimestamp: '2026-01-04T00:00:00Z',
    },
  ].map(row => ({
    id: row.name,
    cluster: 'c1',
    origin: 'cluster',
    kind: null,
    components: [],
    ...row,
  }));

  function Table({
    sorting = [],
    columnFilters = [],
    showColumnFilters = false,
  }: {
    sorting?: { id: string; desc: boolean }[];
    columnFilters?: { id: string; value: string[] }[];
    showColumnFilters?: boolean;
  }) {
    const table = useMaterialReactTable({
      data: rows,
      columns: buildDefinitionColumns({
        hasKartaCRD: true,
        showCluster: false,
      }) as any,
      initialState: { sorting, columnFilters, showColumnFilters },
    });
    return createElement(MaterialReactTable, { table: table as any });
  }

  const shownNames = (container: HTMLElement) =>
    Array.from(container.querySelectorAll('tbody tr')).map(
      row => row.querySelector('td')?.textContent
    );

  it('uses the shared text filter for the text columns, and for no other', () => {
    const columns = buildDefinitionColumns({ hasKartaCRD: true, showCluster: true });
    expect(columns.filter(column => column.Filter === TextFilter).map(column => column.id)).toEqual(
      ['name', 'origin', 'kind']
    );
  });

  // The table's own text filter applies typed text after a debounce and does not
  // cancel it on clear, so text typed just before the clear came back.
  it.each([
    ['Name', 'alpha'],
    ['Origin', 'cluster'],
    ['Workload Kind', 'Deployment'],
  ])('clears the %s filter at once, even right after typing', (header, text) => {
    vi.useFakeTimers();
    try {
      const { container } = render(createElement(Table, { showColumnFilters: true }));
      const input = screen.getByPlaceholderText(`Filter by ${header}`) as HTMLInputElement;

      fireEvent.change(input, { target: { value: text } });
      fireEvent.click(within(input.closest('th')!).getByRole('button', { name: 'Clear filter' }));
      act(() => {
        vi.advanceTimersByTime(1000);
      });

      expect(input.value).toBe('');
      expect(shownNames(container)).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sorts Ready with what needs attention first, not alphabetically', () => {
    const { container } = render(createElement(Table, { sorting: [{ id: 'ready', desc: false }] }));
    expect(shownNames(container)).toEqual(['broken', 'waiting', 'silent', 'fine', 'catalog']);
  });

  it('sorts Age newest first, with a definition that has no timestamp last', () => {
    const { container } = render(createElement(Table, { sorting: [{ id: 'age', desc: false }] }));
    expect(shownNames(container)).toEqual(['silent', 'fine', 'waiting', 'broken', 'catalog']);
  });

  it('filters Ready by the exact label, so Ready does not also keep Not Ready', () => {
    const { container } = render(
      createElement(Table, { columnFilters: [{ id: 'ready', value: ['Ready'] }] })
    );
    expect(shownNames(container)).toEqual(['fine']);
  });

  it('filters Ready by several labels', () => {
    const { container } = render(
      createElement(Table, { columnFilters: [{ id: 'ready', value: ['Not Ready', 'Pending'] }] })
    );
    expect(shownNames(container)).toEqual(['broken', 'waiting']);
  });
});

describe('ready and age cells and accessors', () => {
  const column = (id: string) =>
    buildDefinitionColumns({ hasKartaCRD: true, showCluster: false }).find(c => c.id === id)!;
  const accessor = (id: string, row: object) => (column(id).accessorFn as any)(row);
  const renderCell = (id: string, original: object) =>
    render(column(id).Cell!({ row: { original } } as any) as any);

  beforeEach(() => {
    statusCellProps.length = 0;
    dateLabelProps.length = 0;
  });

  it('keys the Ready column by the label the cell shows', () => {
    expect(accessor('ready', { ready: { state: 'ready' } })).toBe('Ready');
    expect(accessor('ready', { ready: { state: 'not-ready' } })).toBe('Not Ready');
    expect(accessor('ready', { ready: { state: 'stale' } })).toBe('Pending');
    expect(accessor('ready', { ready: { state: 'unknown' } })).toBe('Unknown');
    expect(accessor('ready', { ready: { state: 'not-applicable' } })).toBe('N/A');
  });

  it('shows a stale definition as Pending, not as a dash', () => {
    renderCell('ready', { ready: { state: 'stale' } });
    expect(statusCellProps).toHaveLength(1);
    expect(statusCellProps[0].items).toEqual([
      expect.objectContaining({ label: 'Pending', status: 'warning' }),
    ]);
  });

  it('shows the tooltip of the current row, not of the row the cell first rendered', () => {
    const stale = {
      id: 'a/cluster/x',
      ready: { state: 'stale', generation: 2, observedGeneration: 1 },
    };
    const current = {
      id: 'a/cluster/x',
      ready: { state: 'stale', generation: 3, observedGeneration: 1 },
    };
    const { rerender } = render(
      createElement(
        DefinitionRowsContext.Provider,
        { value: new Map([[stale.id, stale]]) as any },
        column('ready').Cell!({ row: { original: stale } } as any) as any
      )
    );
    expect(statusCellProps[statusCellProps.length - 1].items[0].tooltip).toMatch(/1 of 2/);

    // Same label, so the column value is unchanged and the table keeps the old
    // row in the cell.
    expect(accessor('ready', stale)).toBe(accessor('ready', current));
    rerender(
      createElement(
        DefinitionRowsContext.Provider,
        { value: new Map([[current.id, current]]) as any },
        column('ready').Cell!({ row: { original: stale } } as any) as any
      )
    );
    expect(statusCellProps[statusCellProps.length - 1].items[0].tooltip).toMatch(/1 of 3/);
  });

  it('shows a built-in definition as plain N/A, not as a dash', () => {
    renderCell('ready', { ready: { state: 'not-applicable' } });
    expect(statusCellProps).toHaveLength(1);
    expect(statusCellProps[0].items).toEqual([
      expect.objectContaining({ label: 'N/A', status: '', plain: true }),
    ]);
  });

  it('keys the Age column by the negated time, so the newest is first, and by 0 without one', () => {
    const newer = accessor('age', { creationTimestamp: '2026-01-02T00:00:00Z' });
    const older = accessor('age', { creationTimestamp: '2026-01-01T00:00:00Z' });
    expect(newer).toBeLessThan(older);
    expect(accessor('age', { creationTimestamp: '' })).toBe(0);
  });

  it('shows the age as a date label', () => {
    renderCell('age', { creationTimestamp: '2026-01-02T00:00:00Z' });
    expect(dateLabelProps).toEqual([{ date: '2026-01-02T00:00:00Z', format: 'mini' }]);
  });

  it('shows a dash for an age it does not have', () => {
    renderCell('age', { creationTimestamp: '' });
    expect(dateLabelProps).toHaveLength(0);
    expect(screen.getByText('-')).toBeTruthy();
  });
});
