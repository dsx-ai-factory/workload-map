// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatSeconds, useLoadTimings } from './useLoadTimings';

describe('useLoadTimings', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('records when a stage was ready, counted from when the page began', () => {
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(1000);
    const { result } = renderHook(() => useLoadTimings());

    now.mockReturnValue(1450);
    act(() => result.current.mark('engine'));
    now.mockReturnValue(2000);
    act(() => result.current.mark('workload'));

    expect(result.current.times).toEqual({ engine: 450, workload: 1000 });
  });

  it('keeps the first time of a stage that is marked again', () => {
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(0);
    const { result } = renderHook(() => useLoadTimings());

    now.mockReturnValue(300);
    act(() => result.current.mark('engine'));
    now.mockReturnValue(900);
    act(() => result.current.mark('engine'));

    expect(result.current.times).toEqual({ engine: 300 });
  });

  it('hands out the same mark function on every render', () => {
    const { result, rerender } = renderHook(() => useLoadTimings());
    const first = result.current.mark;

    rerender();

    expect(result.current.mark).toBe(first);
  });
});

describe('formatSeconds', () => {
  it('writes milliseconds as seconds with two decimals', () => {
    expect(formatSeconds(0)).toBe('0.00 s');
    expect(formatSeconds(1234)).toBe('1.23 s');
    expect(formatSeconds(20050)).toBe('20.05 s');
  });
});
