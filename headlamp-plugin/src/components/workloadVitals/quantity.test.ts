// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import { parseQuantity } from './quantity';

describe('parseQuantity', () => {
  it.each([
    ['2', 2],
    ['0.5', 0.5],
    ['500m', 0.5],
    ['250000000n', 0.25],
    ['1500u', 0.0015],
    ['1k', 1000],
    ['128M', 128e6],
    ['2G', 2e9],
    ['1Ki', 1024],
    ['512Mi', 512 * 1024 ** 2],
    ['2Gi', 2 * 1024 ** 3],
    ['1.5Gi', 1.5 * 1024 ** 3],
    ['1e3', 1000],
    ['12E6', 12e6],
    ['5e-1', 0.5],
    [' 4 ', 4],
    ['1E', 1e18],
    ['1Ei', 1024 ** 6],
    ['.5', 0.5],
    ['5.', 5],
    ['+3', 3],
    ['-2', -2],
    ['-500m', -0.5],
  ])('reads %s as %d', (text, expected) => {
    expect(parseQuantity(text)).toBeCloseTo(expected, 12);
  });

  it.each([
    ['abc'],
    ['Gi'],
    ['1Xi'],
    ['1mi'],
    ['1 Gi'],
    ['1.2.3'],
    ['1Gie3'],
    ['1e'],
    ['--1'],
    [''],
  ])('does not read %j, and says so instead of returning 0', text => {
    expect(parseQuantity(text)).toBeNull();
  });

  it('does not read a missing value', () => {
    expect(parseQuantity(undefined)).toBeNull();
    expect(parseQuantity(null)).toBeNull();
  });

  it('does not return a figure that is not finite', () => {
    expect(parseQuantity('1e999')).toBeNull();
    expect(parseQuantity('0e999999')).toBeNull();
  });

  it('refuses a value longer than any quantity, quickly', () => {
    const started = Date.now();
    expect(parseQuantity(`${'1'.repeat(100_000)}!`)).toBeNull();
    expect(Date.now() - started).toBeLessThan(200);
  });

  it('keeps a real zero apart from an unreadable value', () => {
    expect(parseQuantity('0')).toBe(0);
    expect(parseQuantity('0m')).toBe(0);
  });
});
