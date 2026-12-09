// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import { isForbidden } from './isForbidden';

describe('isForbidden', () => {
  it('is true for an error carrying a 403 status', () => {
    expect(isForbidden(Object.assign(new Error('forbidden'), { status: 403 }))).toBe(true);
  });

  it('is false for any other status, and for an error without one', () => {
    expect(isForbidden(Object.assign(new Error('boom'), { status: 500 }))).toBe(false);
    expect(isForbidden(new Error('dropped connection'))).toBe(false);
  });

  it('is false for nothing at all', () => {
    expect(isForbidden(null)).toBe(false);
    expect(isForbidden(undefined)).toBe(false);
  });
});
