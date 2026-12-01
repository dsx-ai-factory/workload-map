// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { definitionsHook, discoveryHook, definitionsResult, discoveryResult } = vi.hoisted(() => ({
  definitionsHook: vi.fn(),
  discoveryHook: vi.fn(),
  definitionsResult: { current: (() => ({})) as () => any },
  discoveryResult: { current: {} as any },
}));

vi.mock('../useKartaDefinitions/useKartaDefinitions', () => ({
  useKartaDefinitions: (...args: unknown[]) => {
    definitionsHook(...args);
    return definitionsResult.current();
  },
}));
vi.mock('../useServedKinds/useServedKinds', () => ({
  servedKindKey: (group: string, version: string, kind: string) => `${group}/${version}/${kind}`,
  useServedKinds: (...args: unknown[]) => {
    discoveryHook(...args);
    return discoveryResult.current;
  },
}));

import { DefinitionsFetcher } from './DefinitionsFetcher';

const kind = { group: 'apps', version: 'v1', kind: 'Deployment' };

// Rebuilt on every call, as the real hook does: only the content stays equal.
const hookResult = (name = 'apps-deployment-v1', overrides: object = {}) => ({
  listed: [
    {
      origin: 'catalog',
      status: 'active',
      karta: {
        metadata: { name },
        spec: { structureDefinition: { rootComponent: { name, kind } } },
      },
    },
  ],
  crdMissing: false,
  loading: false,
  statusPending: false,
  error: null,
  ...overrides,
});

// The answers a real discovery hook keeps in state, so their identity is stable.
const served = new Map();
const failedGroupVersions = new Set<string>();
const groupVersionErrors = new Map<string, unknown>();
const discovery = (overrides: object = {}) => ({
  served,
  failedGroupVersions,
  groupVersionErrors,
  loading: false,
  error: null,
  ...overrides,
});

beforeEach(() => {
  definitionsHook.mockReset();
  discoveryHook.mockReset();
  definitionsResult.current = () => hookResult();
  discoveryResult.current = discovery();
});

describe('DefinitionsFetcher', () => {
  it('forwards the cluster and the attempt to both hooks, and the root kinds to discovery', () => {
    render(<DefinitionsFetcher cluster="a" attempt={3} onState={vi.fn()} />);
    expect(definitionsHook).toHaveBeenCalledWith('a', 3);
    expect(discoveryHook).toHaveBeenCalledWith('a', [kind], 3);
  });

  it('reports the definitions, the status flags and the discovery state, error included', () => {
    const onState = vi.fn();
    const apisDown = new Error('apis down');
    definitionsResult.current = () => hookResult('job', { statusPending: true, crdMissing: true });
    discoveryResult.current = discovery({ error: apisDown, loading: true });
    render(<DefinitionsFetcher cluster="a" onState={onState} />);

    expect(onState).toHaveBeenCalledTimes(1);
    expect(onState).toHaveBeenCalledWith('a', {
      definitions: hookResult('job').listed,
      crdMissing: true,
      loading: false,
      statusPending: true,
      error: null,
      discovery: {
        served,
        failedGroupVersions,
        groupVersionErrors,
        loading: true,
        error: apisDown,
      },
    });
    // Whole, not copied field by field, so a field added to it is reported too.
    expect(onState.mock.calls[0][1].discovery).toBe(discoveryResult.current);
  });

  it('asks discovery about the kind of every listed definition, selected or not', () => {
    const selected = hookResult('cluster-deployment').listed[0];
    const overridden = { ...hookResult('apps-deployment-v1').listed[0], status: 'inactive' };
    const unmapped = { origin: 'catalog', status: 'inactive', karta: { metadata: { name: 'x' } } };
    definitionsResult.current = () => ({
      ...hookResult(),
      listed: [selected, overridden, unmapped],
    });
    render(<DefinitionsFetcher cluster="a" onState={vi.fn()} />);
    expect(discoveryHook.mock.calls[0][1]).toEqual([kind, kind, undefined]);
  });

  it('does not report again when only rebuilt objects change, which would loop', () => {
    const onState = vi.fn();
    const { rerender } = render(<DefinitionsFetcher cluster="a" onState={onState} />);
    rerender(<DefinitionsFetcher cluster="a" onState={onState} />);
    rerender(<DefinitionsFetcher cluster="a" onState={onState} />);
    expect(onState).toHaveBeenCalledTimes(1);
  });

  it('reports again when the definitions content changes', () => {
    const onState = vi.fn();
    const { rerender } = render(<DefinitionsFetcher cluster="a" onState={onState} />);
    definitionsResult.current = () => hookResult('other');
    rerender(<DefinitionsFetcher cluster="a" onState={onState} />);
    expect(onState).toHaveBeenCalledTimes(2);
    expect(onState.mock.calls[1][1].definitions[0].karta.metadata.name).toBe('other');
  });

  it('reports again when a cluster definition is updated, status included', () => {
    const withVersion = (resourceVersion: string) => ({
      ...hookResult(),
      listed: [
        {
          ...hookResult().listed[0],
          origin: 'cluster',
          karta: { ...hookResult().listed[0].karta, metadata: { name: 'a', resourceVersion } },
        },
      ],
    });
    definitionsResult.current = () => withVersion('1');
    const onState = vi.fn();
    const { rerender } = render(<DefinitionsFetcher cluster="a" onState={onState} />);
    rerender(<DefinitionsFetcher cluster="a" onState={onState} />);
    expect(onState).toHaveBeenCalledTimes(1);
    definitionsResult.current = () => withVersion('2');
    rerender(<DefinitionsFetcher cluster="a" onState={onState} />);
    expect(onState).toHaveBeenCalledTimes(2);
  });

  it('reports again when discovery fails after the first report', () => {
    const onState = vi.fn();
    const { rerender } = render(<DefinitionsFetcher cluster="a" onState={onState} />);
    discoveryResult.current = discovery({ error: new Error('apis down') });
    rerender(<DefinitionsFetcher cluster="a" onState={onState} />);
    expect(onState).toHaveBeenCalledTimes(2);
    expect(onState.mock.calls[1][1].discovery.error.message).toBe('apis down');
  });
});
