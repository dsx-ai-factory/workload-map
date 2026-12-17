// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { KARTA_PHASES, STATUS_UNAVAILABLE_LABEL } from '../../status/phases';
import { buildWorkloadColumns, OPTIONAL_COLUMN_IDS } from './columns';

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

const DEFAULT_COLUMN_IDS = ['workload', 'type', 'namespace', 'status', 'age'];

describe('buildWorkloadColumns', () => {
  it('omits the cluster column when includeCluster is false', () => {
    const columns = buildWorkloadColumns(false);

    expect(columns.map(c => c.id)).toEqual([...DEFAULT_COLUMN_IDS, ...OPTIONAL_COLUMN_IDS]);
  });

  it('includes the cluster column right after the default columns when includeCluster is true', () => {
    const columns = buildWorkloadColumns(true);

    expect(columns.map(c => c.id)).toEqual([
      ...DEFAULT_COLUMN_IDS,
      'cluster',
      ...OPTIONAL_COLUMN_IDS,
    ]);
  });

  it('filters type and namespace by picking values rather than typing them', () => {
    const columns = buildWorkloadColumns(true);

    for (const id of ['type', 'namespace']) {
      expect(columns.find(c => c.id === id)?.filterVariant).toBe('multi-select');
    }
  });

  it('every optional column id in OPTIONAL_COLUMN_IDS has a matching column', () => {
    const columns = buildWorkloadColumns(true);
    const ids = new Set(columns.map(c => c.id));

    for (const optionalId of OPTIONAL_COLUMN_IDS) {
      expect(ids.has(optionalId)).toBe(true);
    }
  });

  // Age and components are not filtered, each for its own reason below.
  it('offers each other column a filter, picking the control from its values', () => {
    const columns = buildWorkloadColumns(true);
    const variant = (id: string) => columns.find(column => column.id === id)?.filterVariant;

    expect(
      columns.filter(column => column.enableColumnFilter === false).map(column => column.id)
    ).toEqual(['age', 'components']);
    for (const id of ['type', 'namespace', 'cluster', 'status']) {
      expect(variant(id)).toBe('multi-select');
    }
    // The range filter is two debounced text boxes, which keep the rows
    // filtered when cleared right after typing.
    expect(variant('components')).toBeUndefined();
    // The date-range variant needs a LocalizationProvider Headlamp does not
    // mount, so opening it crashes the page.
    expect(variant('age')).toBeUndefined();
    // Names are typed, not picked: there are as many as there are workloads.
    expect(variant('workload')).toBeUndefined();
  });

  // The table's own multi-select match is a substring test, which kept
  // "team-b" when "team" was picked.
  it('matches type, namespace and cluster exactly, not by substring', () => {
    const columns = buildWorkloadColumns(true);
    for (const id of ['type', 'namespace', 'cluster']) {
      const column = columns.find(candidate => candidate.id === id)!;
      const match = (value: string, selected: string[]) =>
        (column.filterFn as any)({ getValue: () => value }, id, selected);

      expect(match('team', ['team'])).toBe(true);
      expect(match('team-b', ['team'])).toBe(false);
      expect(match('team-b', ['team', 'team-b'])).toBe(true);
    }
  });

  // Unticking every value leaves [], which would keep the header showing a
  // filter unless it is removed.
  it('removes the filter once nothing is selected', () => {
    const column = buildWorkloadColumns(false).find(candidate => candidate.id === 'namespace')!;
    const autoRemove = (column.filterFn as any).autoRemove;

    expect(autoRemove([])).toBe(true);
    expect(autoRemove(undefined)).toBe(true);
    expect(autoRemove(['team'])).toBe(false);
  });

  // The accessor joins the phases, so the default options would be
  // combinations such as "Running,Degraded" rather than the phases themselves.
  it('filters status by individual phase, not by the joined string', () => {
    const status = buildWorkloadColumns(false).find(column => column.id === 'status')!;
    const match = (phases: string[], selected: string[]) =>
      (status.filterFn as any)({ original: { phases } }, 'status', selected);

    expect(status.filterSelectOptions).toContain('Degraded');
    expect(match(['Running', 'Degraded'], ['Degraded'])).toBe(true);
    expect(match(['Running'], ['Degraded'])).toBe(false);
    // Several selected phases match a workload holding any one of them.
    expect(match(['Running'], ['Degraded', 'Running'])).toBe(true);
    expect(match(['Running'], [])).toBe(true);
  });

  // The accessor is negated so that ascending is newest first. Sorting it
  // descending would put the oldest workload on top.
  // Headlamp skips re-rendering a cell whose accessor value is unchanged.
  it('changes the status value when only the evaluation error changes', () => {
    const status = buildWorkloadColumns(false).find(column => column.id === 'status')!;
    const value = (row: Record<string, unknown>) => (status.accessorFn as any)(row);

    const pending = value({ phases: [] });
    const failed = value({ phases: [], statusError: 'engine unavailable' });
    const recovered = value({ phases: [] });

    expect(failed).not.toBe(pending);
    expect(recovered).toBe(pending);
    expect(value({ phases: ['Running'] })).not.toBe(pending);
    expect(failed).toContain('Unavailable');
    expect(failed).toContain('engine unavailable');
    expect(pending).toBe('[]');
    expect(value({ phases: ['Running'] })).toBe('["Running"]');
    // Only Undefined shows the definition, so a search for its name does not
    // match every workload of that definition.
    expect(value({ phases: ['Running'], definitionName: 'pytorchjob' })).toBe('["Running"]');
    expect(value({ phases: ['Undefined'], definitionName: 'pytorchjob' })).not.toBe(
      value({ phases: ['Undefined'] })
    );
  });

  it('shows the evaluation error in place of the phases, with the error as its tooltip', () => {
    const status = buildWorkloadColumns(false).find(column => column.id === 'status')!;
    const cell = (original: Record<string, unknown>) =>
      render((status.Cell as any)({ row: { original } }));

    const { unmount } = cell({ phases: ['Running'], statusError: 'engine unavailable' });
    expect(screen.getByRole('button', { name: 'Unavailable' })).toBeTruthy();
    expect(screen.queryByText('Running')).toBeNull();
    unmount();

    cell({ phases: ['Running'] });
    expect(screen.getByText('Running')).toBeTruthy();
    expect(screen.queryByText('Unavailable')).toBeNull();
  });

  it('gives the Unavailable pill the error status and the error as its explanation', () => {
    const status = buildWorkloadColumns(false).find(column => column.id === 'status')!;
    const element = (status.Cell as any)({
      row: { original: { phases: [], statusError: 'engine unavailable' } },
    });

    expect(element.props.items).toEqual([
      { label: STATUS_UNAVAILABLE_LABEL, status: 'error', tooltip: 'engine unavailable' },
    ]);
  });

  it('offers Unavailable as a status filter and matches the rows whose status failed', () => {
    const status = buildWorkloadColumns(false).find(column => column.id === 'status')!;
    expect(status.filterSelectOptions).toEqual([...KARTA_PHASES, STATUS_UNAVAILABLE_LABEL]);

    const match = (original: Record<string, unknown>, selected: string[]) =>
      (status.filterFn as any)({ original }, 'status', selected);
    const failed = { phases: [], statusError: 'engine unavailable' };
    const running = { phases: ['Running'] };

    expect(match(failed, [STATUS_UNAVAILABLE_LABEL])).toBe(true);
    expect(match(running, [STATUS_UNAVAILABLE_LABEL])).toBe(false);
    expect(match(running, ['Running'])).toBe(true);
    expect(match(running, ['Running', STATUS_UNAVAILABLE_LABEL])).toBe(true);
    // Shown as Unavailable, so not found by a phase it may still carry.
    expect(match({ phases: ['Running'], statusError: 'x' }, ['Running'])).toBe(false);
    expect(match(failed, ['Running'])).toBe(false);
    expect(match(failed, [])).toBe(true);
  });

  // The pill of a failed status is the red one, so it sorts where the worst
  // pills do, ahead of Failed, and not after Completed.
  it('sorts a workload whose status failed ahead of every phase', () => {
    const status = buildWorkloadColumns(false).find(column => column.id === 'status')!;
    const compare = (a: Record<string, unknown>, b: Record<string, unknown>) =>
      (status.sortingFn as any)({ original: a }, { original: b });
    const failedStatus = { phases: [], statusError: 'engine unavailable' };

    expect(compare(failedStatus, { phases: ['Failed'] })).toBeLessThan(0);
    expect(compare({ phases: ['Running'] }, failedStatus)).toBeGreaterThan(0);
    expect(compare(failedStatus, { phases: [] })).toBeLessThan(0);
    // Shown as Unavailable, so a phase it may still carry does not count.
    expect(compare({ phases: ['Running'], statusError: 'x' }, { phases: ['Failed'] })).toBeLessThan(
      0
    );
    expect(compare(failedStatus, { phases: [], statusError: 'other' })).toBe(0);
  });

  it('sorts status by worst phase rather than alphabetically', () => {
    const status = buildWorkloadColumns(false).find(column => column.id === 'status')!;
    const compare = (a: string[], b: string[]) =>
      (status.sortingFn as any)({ original: { phases: a } }, { original: { phases: b } });

    // Failed is worse than Completed, so it sorts first despite C < F.
    expect(compare(['Failed'], ['Completed'])).toBeLessThan(0);
    expect(compare(['Completed'], ['Failed'])).toBeGreaterThan(0);
    // A workload matching several sorts by its worst.
    expect(compare(['Running', 'Degraded'], ['Running'])).toBeLessThan(0);
    // An unrecognised phase sorts last rather than first.
    expect(compare(['Mystery'], ['Undefined'])).toBeGreaterThan(0);
  });
});
