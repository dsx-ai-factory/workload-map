// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { evaluatePhases } = vi.hoisted(() => ({ evaluatePhases: vi.fn() }));
vi.mock('../../lib/karta/kartaUtil', () => ({ evaluatePhases }));

import type { Definition } from '../../lib/karta/definitions';
import type { Workload } from '../../lib/karta/karta.types';
import { useWorkloadPhases } from './useWorkloadPhases';

function definition(resourceVersion = '1'): Definition {
  return {
    origin: 'cluster',
    rootKind: { group: 'kubeflow.org', version: 'v1', kind: 'PyTorchJob' },
    karta: {
      apiVersion: 'run.ai/v1alpha1',
      kind: 'Karta',
      metadata: { name: 'pytorchjob', resourceVersion },
    },
  };
}

function workload(resourceVersion = '1'): Workload {
  return {
    apiVersion: 'kubeflow.org/v1',
    kind: 'PyTorchJob',
    metadata: { name: 'bert', resourceVersion },
  };
}

beforeEach(() => {
  evaluatePhases.mockReset();
  evaluatePhases.mockResolvedValue(['Running']);
});

describe('useWorkloadPhases', () => {
  it('evaluates the workload through its definition', async () => {
    const def = definition();
    const { result } = renderHook(() => useWorkloadPhases(def, workload()));

    await waitFor(() => expect(result.current.phases).toEqual(['Running']));
    expect(evaluatePhases).toHaveBeenCalledWith(def.karta, expect.objectContaining({ kind: 'PyTorchJob' }));
  });

  it('does not evaluate until the workload is there', () => {
    renderHook(() => useWorkloadPhases(definition(), undefined));

    expect(evaluatePhases).not.toHaveBeenCalled();
  });

  // The definition is rebuilt on every render, so its identity cannot key the
  // effect: it would rerun, and set state, forever.
  it('evaluates once for a definition that is rebuilt every render', async () => {
    const { result, rerender } = renderHook(() => useWorkloadPhases(definition(), workload()));
    await waitFor(() => expect(result.current.phases).toEqual(['Running']));

    rerender();
    rerender();

    expect(evaluatePhases).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a new workload version', workload('2'), definition()],
    ['a new definition version', workload(), definition('2')],
  ])('evaluates again for %s', async (_case, nextWorkload, nextDefinition) => {
    const { result, rerender } = renderHook(
      ({ def, wl }) => useWorkloadPhases(def, wl),
      { initialProps: { def: definition(), wl: workload() } }
    );
    await waitFor(() => expect(result.current.phases).toEqual(['Running']));

    rerender({ def: nextDefinition, wl: nextWorkload });

    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(2));
  });

  it('reports a failed evaluation with its message and no phases', async () => {
    evaluatePhases.mockRejectedValue(new Error('wasm down'));

    const { result } = renderHook(() => useWorkloadPhases(definition(), workload()));

    await waitFor(() => expect(result.current).toEqual({ phases: [], error: 'wasm down' }));
  });

  it('reports a rejection that is not an Error as text', async () => {
    evaluatePhases.mockRejectedValue('boom');

    const { result } = renderHook(() => useWorkloadPhases(definition(), workload()));

    await waitFor(() => expect(result.current.error).toBe('boom'));
  });

  // A late result for an older version must not overwrite the current state.
  it('ignores a result that arrives after the workload changed', async () => {
    let resolveFirst: (phases: string[]) => void = () => {};
    evaluatePhases
      .mockReturnValueOnce(new Promise<string[]>(resolve => (resolveFirst = resolve)))
      .mockResolvedValueOnce(['Degraded']);
    const { result, rerender } = renderHook(
      ({ wl }) => useWorkloadPhases(definition(), wl),
      { initialProps: { wl: workload('1') } }
    );

    rerender({ wl: workload('2') });
    await waitFor(() => expect(result.current.phases).toEqual(['Degraded']));
    resolveFirst(['Running']);
    await Promise.resolve();

    expect(result.current.phases).toEqual(['Degraded']);
  });
});
