// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { buildTree } = vi.hoisted(() => ({ buildTree: vi.fn() }));
vi.mock('../../lib/karta/kartaUtil', () => ({ buildTree }));

import type { Definition } from '../../lib/karta/definitions';
import type { Workload, WorkloadTree } from '../../lib/karta/karta.types';
import { useWorkloadTree } from './useWorkloadTree';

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

function workload(resourceVersion = '1', uid = 'uid-1'): Workload {
  return {
    apiVersion: 'kubeflow.org/v1',
    kind: 'PyTorchJob',
    metadata: { name: 'bert', resourceVersion, uid },
  };
}

const tree = (phase: string): WorkloadTree => ({ Status: { Phases: [phase] }, Children: [] });

beforeEach(() => {
  buildTree.mockReset();
  buildTree.mockResolvedValue(tree('Running'));
});

describe('useWorkloadTree', () => {
  it('builds the tree of the workload through its definition', async () => {
    const def = definition();
    const { result } = renderHook(() => useWorkloadTree(def, workload()));

    await waitFor(() => expect(result.current.tree).toEqual(tree('Running')));
    expect(buildTree).toHaveBeenCalledWith(
      def.karta,
      expect.objectContaining({ kind: 'PyTorchJob' })
    );
  });

  it('does not build until the workload is there', () => {
    const { result } = renderHook(() => useWorkloadTree(definition(), undefined));

    expect(buildTree).not.toHaveBeenCalled();
    expect(result.current).toEqual({ tree: null });
  });

  it('builds once for a definition that is rebuilt every render', async () => {
    const { result, rerender } = renderHook(() => useWorkloadTree(definition(), workload()));
    await waitFor(() => expect(result.current.tree).not.toBeNull());

    rerender();
    rerender();

    expect(buildTree).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a new workload version', workload('2'), definition()],
    ['a new definition version', workload(), definition('2')],
    [
      'another catalog entry for the same kind',
      workload(),
      { ...definition(''), origin: 'catalog' as const },
    ],
  ])('builds again for %s', async (_case, nextWorkload, nextDefinition) => {
    const { result, rerender } = renderHook(({ def, wl }) => useWorkloadTree(def, wl), {
      initialProps: { def: definition(), wl: workload() },
    });
    await waitFor(() => expect(result.current.tree).not.toBeNull());

    rerender({ def: nextDefinition, wl: nextWorkload });

    await waitFor(() => expect(buildTree).toHaveBeenCalledTimes(2));
  });

  it('never returns the tree of a workload it replaced', async () => {
    buildTree.mockResolvedValueOnce(tree('Running'));
    const { result, rerender } = renderHook(({ wl }) => useWorkloadTree(definition(), wl), {
      initialProps: { wl: workload('1', 'uid-1') },
    });
    await waitFor(() => expect(result.current.tree).toEqual(tree('Running')));

    buildTree.mockReturnValueOnce(new Promise(() => {}));
    rerender({ wl: workload('1', 'uid-2') });

    expect(result.current).toEqual({ tree: null });
  });

  it('ignores a build that finishes after a newer one started', async () => {
    let finishOlder: (tree: WorkloadTree) => void = () => undefined;
    buildTree.mockReturnValueOnce(new Promise<WorkloadTree>(resolve => (finishOlder = resolve)));
    buildTree.mockResolvedValueOnce(tree('Running'));
    const { result, rerender } = renderHook(({ wl }) => useWorkloadTree(definition(), wl), {
      initialProps: { wl: workload('1') },
    });

    rerender({ wl: workload('2') });
    await waitFor(() => expect(result.current.tree).toEqual(tree('Running')));
    await act(async () => finishOlder(tree('Failed')));

    expect(result.current.tree).toEqual(tree('Running'));
  });

  it('reports a failed build and no tree', async () => {
    buildTree.mockRejectedValue(new Error('engine failed'));

    const { result } = renderHook(() => useWorkloadTree(definition(), workload()));

    await waitFor(() => expect(result.current.error).toBe('engine failed'));
    expect(result.current.tree).toBeNull();
  });
});
