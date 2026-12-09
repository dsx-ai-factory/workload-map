// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useReadableCRDs } from './useReadableCRDs';

describe('useReadableCRDs', () => {
  it('starts with no readable cluster', () => {
    const { result } = renderHook(() => useReadableCRDs());
    expect(result.current[0].size).toBe(0);
  });

  it('adds a cluster that became readable and drops one that no longer is', () => {
    const { result } = renderHook(() => useReadableCRDs());

    act(() => result.current[1]('a', true));
    act(() => result.current[1]('b', true));
    expect([...result.current[0]].sort()).toEqual(['a', 'b']);

    act(() => result.current[1]('a', false));
    expect([...result.current[0]]).toEqual(['b']);
  });

  it('keeps the same set when a report changes nothing, so nothing re-renders', () => {
    const { result } = renderHook(() => useReadableCRDs());
    act(() => result.current[1]('a', true));
    const before = result.current[0];

    act(() => result.current[1]('a', true));
    act(() => result.current[1]('unknown', false));

    expect(result.current[0]).toBe(before);
  });
});
