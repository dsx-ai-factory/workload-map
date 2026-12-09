// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getKartaWasm } = vi.hoisted(() => ({ getKartaWasm: vi.fn() }));
vi.mock('../../lib/karta/karta', () => ({ getKartaWasm }));

import { useEngineLoad } from './useEngineLoad';

describe('useEngineLoad', () => {
  beforeEach(() => {
    getKartaWasm.mockReset();
  });

  it('reports the failure, then recovers when retried', async () => {
    getKartaWasm.mockRejectedValueOnce(new Error('wasm load failed'));
    const { result } = renderHook(() => useEngineLoad());
    await waitFor(() => expect(result.current.error?.message).toBe('wasm load failed'));
    expect(result.current.attempt).toBe(0);

    getKartaWasm.mockResolvedValueOnce({ buildTree: vi.fn(), listCatalog: vi.fn() });
    act(() => result.current.retry());

    expect(result.current.attempt).toBe(1);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
    expect(getKartaWasm).toHaveBeenCalledTimes(2);
  });
});
