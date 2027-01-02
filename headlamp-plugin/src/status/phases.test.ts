// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import {
  hasEnded,
  isRunning,
  isSuspended,
  KARTA_PHASES,
  phaseColor,
  phaseItems,
  readyCountToKartaPhase,
  STATUS_UNAVAILABLE_LABEL,
  statusItems,
  statusSeverity,
  UNDEFINED_PHASE_TOOLTIP,
  worstPhaseSeverity,
} from './phases';

describe('the phase table', () => {
  it('gives each of the nine phases a hue of its own', () => {
    const colors = phaseItems(KARTA_PHASES).map(item => item.color);

    expect(colors).toHaveLength(9);
    expect(colors.every(color => color !== undefined)).toBe(true);
    expect(new Set(colors).size).toBe(9);
  });

  it('lists the nine phases worst first, each in its status bucket', () => {
    expect(phaseItems(KARTA_PHASES).map(item => [item.label, item.status])).toEqual([
      ['Failed', 'error'],
      ['Degraded', 'warning'],
      ['Suspending', 'warning'],
      ['Resuming', ''],
      ['Suspended', ''],
      ['Initializing', ''],
      ['Running', 'success'],
      ['Completed', ''],
      ['Undefined', ''],
    ]);
  });

  it('ranks every phase by its place in that order, from 1', () => {
    expect(KARTA_PHASES.map(phase => worstPhaseSeverity([phase]))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
  });

  it('puts an unknown phase after every known one in the pills and in the table', () => {
    expect(worstPhaseSeverity(['SomeFuturePhase'])).toBeGreaterThan(
      worstPhaseSeverity(['Undefined'])
    );
    expect(phaseItems(['SomeFuturePhase', 'Undefined']).map(item => item.label)).toEqual([
      'Undefined',
      'SomeFuturePhase',
    ]);
  });
});

describe('statusSeverity', () => {
  it('is the worst phase, and ahead of every phase when the status failed', () => {
    expect(statusSeverity(['Running', 'Degraded'])).toBe(worstPhaseSeverity(['Degraded']));
    expect(statusSeverity([])).toBe(worstPhaseSeverity([]));
    expect(statusSeverity([], 'engine unavailable')).toBeLessThan(worstPhaseSeverity(['Failed']));
    expect(statusSeverity(['Running'], 'engine unavailable')).toBe(
      statusSeverity([], 'engine unavailable')
    );
  });
});

describe('statusItems', () => {
  it('is the phases of a workload whose status was evaluated', () => {
    expect(statusItems(['Running', 'Degraded'])).toEqual(phaseItems(['Running', 'Degraded']));
  });

  it('is Unavailable alone, as an error with the reason, when it could not be', () => {
    expect(statusItems(['Running'], 'engine unavailable')).toEqual([
      { label: STATUS_UNAVAILABLE_LABEL, status: 'error', tooltip: 'engine unavailable' },
    ]);
    expect(statusItems([], 'engine unavailable')).toHaveLength(1);
  });
});

describe('phaseItems', () => {
  it('shows a phase once, however often it is repeated', () => {
    expect(
      phaseItems(['Running', 'Running', 'Degraded', 'Running']).map(item => item.label)
    ).toEqual(['Degraded', 'Running']);
  });

  it('orders matched phases worst first', () => {
    expect(phaseItems(['Running', 'Degraded']).map(item => item.label)).toEqual([
      'Degraded',
      'Running',
    ]);
  });

  it('maps phases onto status buckets and hues', () => {
    expect(phaseItems(['Failed', 'Degraded', 'Running', 'Completed'])).toEqual([
      { label: 'Failed', status: 'error', color: 'red' },
      { label: 'Degraded', status: 'warning', color: 'orange' },
      { label: 'Running', status: 'success', color: 'green' },
      { label: 'Completed', status: '', color: 'blueGrey' },
    ]);
  });

  it('keeps an unrecognized phase, last and neutral', () => {
    expect(phaseItems(['SomeFuturePhase', 'Running'])).toEqual([
      { label: 'Running', status: 'success', color: 'green' },
      { label: 'SomeFuturePhase', status: '', color: 'grey' },
    ]);
  });

  it('explains Undefined, and points it at the definition when one is given', () => {
    const definition = { cluster: 'local', name: 'pytorchjob' };

    expect(phaseItems(['Undefined'])).toEqual([
      { label: 'Undefined', status: '', color: 'grey', tooltip: UNDEFINED_PHASE_TOOLTIP },
    ]);
    expect(phaseItems(['Undefined'], definition)[0]).toMatchObject({ definition });
  });

  it('gives no other phase a tooltip or a definition', () => {
    const items = phaseItems(['Running', 'Degraded'], { cluster: 'local', name: 'pytorchjob' });

    expect(items.some(item => item.tooltip !== undefined || item.definition !== undefined)).toBe(
      false
    );
  });

  it('keeps Undefined last among the phases it is shown with', () => {
    expect(phaseItems(['Undefined', 'Running', 'Degraded']).map(item => item.label)).toEqual([
      'Degraded',
      'Running',
      'Undefined',
    ]);
  });
});

describe('worstPhaseSeverity', () => {
  it('is the severity of the worst phase, unknown phases last', () => {
    expect(worstPhaseSeverity(['Running', 'Failed'])).toBe(1);
    expect(worstPhaseSeverity(['SomeFuturePhase'])).toBe(Number.MAX_SAFE_INTEGER);
    expect(worstPhaseSeverity([])).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe('hasEnded', () => {
  it('is true for Completed and Failed, alone or beside another phase', () => {
    expect(hasEnded(['Completed'])).toBe(true);
    expect(hasEnded(['Degraded', 'Failed'])).toBe(true);
  });

  it('is false for any other phase, and for none', () => {
    expect(hasEnded(['Running', 'Degraded'])).toBe(false);
    expect(hasEnded([])).toBe(false);
  });
});

describe('isRunning and isSuspended', () => {
  it('tell a running workload from a suspended one', () => {
    expect(isRunning(['Running'])).toBe(true);
    expect(isRunning(['Degraded'])).toBe(true);
    expect(isRunning(['Degraded', 'Suspending'])).toBe(false);
    expect(isRunning(['Running', 'Suspended'])).toBe(false);
    expect(isRunning(['Initializing'])).toBe(false);
    expect(isRunning([])).toBe(false);
    expect(isSuspended(['Suspended'])).toBe(true);
    expect(isSuspended(['Resuming'])).toBe(true);
    expect(isSuspended(['Running'])).toBe(false);
  });
});

describe('readyCountToKartaPhase', () => {
  it('is Running when all are ready, Degraded when some are not, Undefined with no pods', () => {
    expect(readyCountToKartaPhase(3, 3, 0)).toBe('Running');
    expect(readyCountToKartaPhase(2, 3, 0)).toBe('Degraded');
    expect(readyCountToKartaPhase(0, 2, 0)).toBe('Degraded');
    expect(readyCountToKartaPhase(0, 0, 0)).toBe('Undefined');
  });

  it('does not count finished pods against the rest', () => {
    expect(readyCountToKartaPhase(1, 3, 2)).toBe('Running');
    expect(readyCountToKartaPhase(0, 3, 2)).toBe('Degraded');
    expect(readyCountToKartaPhase(0, 3, 3)).toBe('Completed');
  });

  it('reads pods that are all still starting as Initializing, and a real shortfall as Degraded', () => {
    expect(readyCountToKartaPhase(0, 3, 0, 3)).toBe('Initializing');
    expect(readyCountToKartaPhase(1, 3, 0, 2)).toBe('Initializing');
    expect(readyCountToKartaPhase(0, 3, 1, 2)).toBe('Initializing');
    expect(readyCountToKartaPhase(1, 3, 0, 1)).toBe('Degraded');
    expect(readyCountToKartaPhase(0, 3, 0, 0)).toBe('Degraded');
  });

  it('judges nothing it cannot count: a shortfall with no finished count is Undefined', () => {
    expect(readyCountToKartaPhase(3, 3, undefined)).toBe('Running');
    expect(readyCountToKartaPhase(2, 5, undefined)).toBe('Undefined');
  });
});

describe('phaseColor', () => {
  it('is the hue the phase chip uses', () => {
    for (const item of phaseItems(KARTA_PHASES)) {
      expect(phaseColor(item.label)).toBe(item.color);
    }
  });

  it('is grey for a phase the table does not know', () => {
    expect(phaseColor('SomeFuturePhase')).toBe('grey');
  });
});
