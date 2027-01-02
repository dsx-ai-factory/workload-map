// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatCores,
  formatRuntime,
  NOT_AVAILABLE,
  podsOf,
  runtimeOf,
  usageText,
} from './vitals';

describe('usageText', () => {
  it('shows used and requested', () => {
    expect(usageText(0.25, 2, formatCores)).toBe('250m / 2');
  });

  it('shows n/a when the usage is missing, never 0', () => {
    expect(usageText(null, 2, formatCores)).toBe('n/a / 2');
    expect(usageText(undefined, 2, formatCores)).toBe('n/a / 2');
  });

  it('shows a measured zero as zero', () => {
    expect(usageText(0, 2, formatCores)).toBe('0m / 2');
  });

  it('shows n/a when nothing is requested', () => {
    expect(usageText(1024 ** 3, null, formatBytes)).toBe('1Gi / n/a');
  });
});

describe('formatCores', () => {
  it.each([
    [0.5, '500m'],
    [0.0004, '0m'],
    [0.9994, '999m'],
    [0.9996, '1'],
    [0.9999, '1'],
    [1, '1'],
    [2.456, '2.46'],
  ])('%d is %s', (cores, text) => {
    expect(formatCores(cores)).toBe(text);
  });
});

describe('formatBytes', () => {
  it.each([
    [512, '512B'],
    [1024, '1Ki'],
    [1048575, '1Mi'],
    [1048064, '1023.5Ki'],
    [1024 ** 3 - 1, '1Gi'],
    [1.5 * 1024 ** 2, '1.5Mi'],
    [3 * 1024 ** 3, '3Gi'],
    [2 * 1024 ** 6, '2048Pi'],
  ])('%d is %s', (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });
});

describe('formatRuntime', () => {
  it.each([
    [45_000, '45s'],
    [125_000, '2m 5s'],
    [2 * 3600_000 + 5 * 60_000, '2h 5m'],
    [21 * 3600_000 + 55 * 60_000, '21h 55m'],
    [(3 * 24 + 4) * 3600_000, '3d 4h'],
    [-5_000, '0s'],
  ])('%d ms is %s', (milliseconds, text) => {
    expect(formatRuntime(milliseconds)).toBe(text);
  });
});

describe('runtimeOf', () => {
  const now = Date.parse('2026-01-01T02:00:00Z');

  const created = '2026-01-01T00:55:00Z';

  it('counts from creation while running, and says where from', () => {
    expect(runtimeOf(created, ['Running'], now)).toEqual({
      text: '1h 5m',
      source: 'since metadata.creationTimestamp',
    });
    expect(runtimeOf(created, ['Degraded'], now).text).toBe('1h 5m');
  });

  it('is n/a once the workload has ended, as no end time is kept', () => {
    expect(runtimeOf(created, ['Completed'], now)).toEqual({
      text: NOT_AVAILABLE,
      source: 'ended, no end time is kept',
    });
  });

  it.each([['Suspended'], ['Suspending'], ['Resuming']])(
    'does not count a %s workload, which is not running',
    phase => {
      expect(runtimeOf(created, [phase], now)).toEqual({
        text: NOT_AVAILABLE,
        source: 'suspended, not running',
      });
    }
  );

  it.each([[['Initializing']], [['Undefined']], [[]]])(
    'does not count a workload that has not started, with phases %j',
    phases => {
      expect(runtimeOf(created, phases, now)).toEqual({
        text: NOT_AVAILABLE,
        source: 'not running yet',
      });
    }
  );

  it('says why a creation time is missing, unreadable or ahead of the clock', () => {
    expect(runtimeOf(undefined, ['Running'], now).source).toBe('no creation time');
    expect(runtimeOf('not a date', ['Running'], now).source).toBe('no creation time');
    expect(runtimeOf('2026-01-01T03:00:00Z', ['Running'], now)).toEqual({
      text: NOT_AVAILABLE,
      source: 'creation time is ahead of this clock',
    });
  });
});

describe('podsOf', () => {
  const attribution = (
    components: [string, number, number][],
    extra: {
      Unattributed?: { Name: string; Namespace: string; Reason: string }[];
      Warnings?: string[];
    } = {}
  ) => ({
    Pods: [],
    Unattributed: [],
    Warnings: [],
    Components: components.map(([Name, Ready, Total]) => ({ Name, Ready, Total, Instances: [] })),
    ...extra,
  });

  it('shows ready/total overall and per top-level component', () => {
    expect(
      podsOf(
        attribution([
          ['root', 23, 24],
          ['driver', 1, 1],
          ['workers', 22, 23],
          ['nested', 22, 23],
        ]),
        ['driver', 'workers']
      )
    ).toEqual({
      text: '23/24',
      breakdown: 'driver 1/1 · workers 22/23',
      source: 'ready/total from pod attribution',
    });
  });

  it('shows a component with no pods as 0/0', () => {
    expect(
      podsOf(
        attribution([
          ['root', 1, 1],
          ['driver', 1, 1],
          ['workers', 0, 0],
        ]),
        ['driver', 'workers']
      ).breakdown
    ).toBe('driver 1/1 · workers 0/0');
  });

  it('names unattributed pods and warnings in the source', () => {
    expect(
      podsOf(
        attribution([['root', 1, 1]], {
          Unattributed: [
            { Name: 'a', Namespace: 'ns', Reason: 'no owner' },
            { Name: 'b', Namespace: 'ns', Reason: 'no owner' },
          ],
          Warnings: ['x'],
        }),
        []
      )
    ).toEqual({
      text: '1/1',
      breakdown: undefined,
      source: 'ready/total from pod attribution, 2 unattributed, counts may be low',
    });
  });

  it('is n/a without a root rollup', () => {
    expect(podsOf(attribution([]), [])).toEqual({
      text: NOT_AVAILABLE,
      source: 'pod attribution unavailable',
    });
  });
});
