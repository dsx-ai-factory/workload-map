// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatCores,
  formatRuntime,
  NOT_AVAILABLE,
  runtimeText,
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

describe('runtimeText', () => {
  const now = Date.parse('2026-01-01T02:00:00Z');

  it('counts from creation', () => {
    expect(runtimeText('2026-01-01T00:55:00Z', ['Running'], now)).toBe('1h 5m');
  });

  it('is n/a once the workload has ended, as no end time is kept', () => {
    expect(runtimeText('2026-01-01T00:55:00Z', ['Completed'], now)).toBe(NOT_AVAILABLE);
  });

  it('is n/a without a readable creation time', () => {
    expect(runtimeText(undefined, ['Running'], now)).toBe(NOT_AVAILABLE);
    expect(runtimeText('not a date', ['Running'], now)).toBe(NOT_AVAILABLE);
  });
});
