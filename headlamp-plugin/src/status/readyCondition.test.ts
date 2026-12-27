// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import type { Karta } from '../lib/karta/karta.types';
import { readyCondition, readySortRank, type ReadyState, readyStatusItem } from './readyCondition';

function karta(
  conditions?: { type: string; status: string; reason?: string; message?: string }[]
): Karta {
  return {
    apiVersion: 'run.ai/v1alpha1',
    kind: 'Karta',
    metadata: { name: 'job' },
    status: conditions ? { conditions } : undefined,
  };
}

describe('readyCondition', () => {
  it('is ready when the Ready condition is True', () => {
    expect(readyCondition(karta([{ type: 'Ready', status: 'True' }]))).toEqual({ state: 'ready' });
  });

  it('carries the reason and message when the Ready condition is False', () => {
    expect(
      readyCondition(
        karta([{ type: 'Ready', status: 'False', reason: 'CRDMissing', message: 'no such CRD' }])
      )
    ).toEqual({ state: 'not-ready', reason: 'CRDMissing', message: 'no such CRD' });
  });

  it('is unknown without status, without conditions, and without a Ready condition', () => {
    expect(readyCondition(karta())).toEqual({ state: 'unknown' });
    expect(readyCondition(karta([]))).toEqual({ state: 'unknown' });
    expect(readyCondition(karta([{ type: 'Validated', status: 'True' }]))).toEqual({
      state: 'unknown',
    });
  });

  it('is unknown when the Ready condition itself is Unknown', () => {
    expect(readyCondition(karta([{ type: 'Ready', status: 'Unknown' }]))).toEqual({
      state: 'unknown',
      reported: true,
    });
  });
});

describe('readyCondition generation', () => {
  function generation(generation: number, observedGeneration: number | undefined): Karta {
    return {
      apiVersion: 'run.ai/v1alpha1',
      kind: 'Karta',
      metadata: { name: 'job', generation },
      status: { conditions: [{ type: 'Ready', status: 'True', observedGeneration }] },
    };
  }

  it('is stale when the verdict predates the latest spec', () => {
    expect(readyCondition(generation(3, 2))).toEqual({
      state: 'stale',
      generation: 3,
      observedGeneration: 2,
    });
  });

  it('trusts the verdict when it covers the current generation', () => {
    expect(readyCondition(generation(3, 3))).toEqual({ state: 'ready' });
  });

  it('trusts the verdict when the condition carries no generation', () => {
    expect(readyCondition(generation(3, undefined))).toEqual({ state: 'ready' });
  });
});

describe('readyStatusItem', () => {
  it('is green when ready', () => {
    expect(readyStatusItem({ state: 'ready' })).toEqual({ label: 'Ready', status: 'success' });
  });

  it('is red and explains itself through the reason and message', () => {
    expect(
      readyStatusItem({ state: 'not-ready', reason: 'CRDMissing', message: 'no CRD' })
    ).toEqual({ label: 'Not Ready', status: 'error', tooltip: 'CRDMissing: no CRD' });
  });

  it('falls back to a generic tooltip when not ready without a reason', () => {
    expect(readyStatusItem({ state: 'not-ready' }).tooltip).toBe('Not ready');
  });

  it('is a warning while the operator has not caught up, and says how far behind it is', () => {
    expect(readyStatusItem({ state: 'stale', generation: 3, observedGeneration: 2 })).toEqual({
      label: 'Pending',
      status: 'warning',
      tooltip: 'Waiting for the operator to observe the latest spec (generation 2 of 3)',
    });
  });

  it('leaves the numbers out of the tooltip when it does not have them', () => {
    const item = readyStatusItem({ state: 'stale' });
    expect(item).toMatchObject({ label: 'Pending', status: 'warning' });
    expect(item.tooltip).toBe('Waiting for the operator to observe the latest spec');
    expect(item.tooltip).not.toMatch(/undefined|generation/);
  });

  it('is plain N/A, and says a built-in definition needs no operator', () => {
    expect(readyStatusItem({ state: 'not-applicable' })).toEqual({
      label: 'N/A',
      status: '',
      plain: true,
      tooltip: 'Built-in definition shipped with Karta. The operator reports no status for it.',
    });
  });

  it('hints that the operator may not be running when nothing was reported', () => {
    const item = readyStatusItem({ state: 'unknown' });
    expect(item.status).toBe('');
    expect(item.tooltip).toMatch(/operator may not be running/);
  });

  it('does not blame the operator when it reported Ready as Unknown', () => {
    const item = readyStatusItem({ state: 'unknown', reported: true });
    expect(item.label).toBe('Unknown');
    expect(item.tooltip).toBe('Readiness is unknown');
    expect(
      readyStatusItem({
        state: 'unknown',
        reported: true,
        reason: 'Probing',
        message: 'warming up',
      }).tooltip
    ).toBe('Readiness is unknown: Probing: warming up');
  });
});

describe('readySortRank', () => {
  it('ranks what needs attention first, and a built-in definition, which is not applicable, last', () => {
    const rank = (state: ReadyState) => readySortRank({ state });
    expect(rank('not-ready')).toBeLessThan(rank('stale'));
    expect(rank('stale')).toBeLessThan(rank('unknown'));
    expect(rank('unknown')).toBeLessThan(rank('ready'));
    expect(rank('ready')).toBeLessThan(rank('not-applicable'));
  });

  it('ranks every state there is, each at its own place', () => {
    const states: ReadyState[] = ['not-applicable', 'not-ready', 'ready', 'stale', 'unknown'];
    const ranks = states.map(state => readySortRank({ state }));
    expect(ranks.every(rank => rank >= 0)).toBe(true);
    expect(new Set(ranks).size).toBe(states.length);
  });
});
