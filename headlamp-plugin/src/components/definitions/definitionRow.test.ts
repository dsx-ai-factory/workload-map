// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import type { ListedDefinition } from '../../lib/karta/definitions';
import { buildDefinitionRow } from './definitionRow';

function definition(origin: 'cluster' | 'catalog'): ListedDefinition {
  return {
    origin,
    rootKind: { group: 'x', version: 'v1', kind: 'JobSet' },
    status: 'active',
    karta: {
      apiVersion: 'run.ai/v1alpha1',
      kind: 'Karta',
      metadata: { name: 'jobset', creationTimestamp: '2026-01-01T00:00:00Z' },
      spec: {
        structureDefinition: {
          rootComponent: { name: 'jobset', kind: { group: 'x', version: 'v1', kind: 'JobSet' } },
          childComponents: [{ name: 'driver' }, { name: 'workers' }],
        },
      },
      status: { conditions: [{ type: 'Ready', status: 'True' }] },
    },
  };
}

describe('buildDefinitionRow', () => {
  it('lists the root and child components', () => {
    expect(buildDefinitionRow(definition('cluster'), 'c1').components).toEqual([
      'jobset',
      'driver',
      'workers',
    ]);
  });

  it('reads the operator condition off cluster definitions only', () => {
    expect(buildDefinitionRow(definition('cluster'), 'c1').ready).toEqual({ state: 'ready' });
    expect(buildDefinitionRow(definition('catalog'), 'c1').ready).toEqual({
      state: 'not-applicable',
    });
  });

  it('keys the same definition on two clusters apart', () => {
    const first = buildDefinitionRow(definition('catalog'), 'c1');
    const second = buildDefinitionRow(definition('catalog'), 'c2');
    expect(first.cluster).toBe('c1');
    expect(first.id).not.toBe(second.id);
  });
});

describe('definitions that name no workload type', () => {
  it('has no kind, and no components when the spec is missing', () => {
    const specless: ListedDefinition = {
      origin: 'catalog',
      rootKind: null,
      status: 'inactive',
      inactiveReason: 'unmapped',
      karta: { apiVersion: 'run.ai/v1alpha1', kind: 'Karta', metadata: { name: 'empty' } },
    };
    const row = buildDefinitionRow(specless, 'c1');
    expect(row.kind).toBeNull();
    expect(row.components).toEqual([]);
    expect(row.status).toBe('inactive');
  });
});

describe('buildDefinitionRow before the cluster definitions have arrived', () => {
  it('is pending, and forgets a reason it cannot know yet', () => {
    const row = buildDefinitionRow(definition('catalog'), 'c1', true);
    expect(row.status).toBe('pending');
    expect(row.inactiveReason).toBeUndefined();
  });

  it('keeps the listed status once they have', () => {
    expect(buildDefinitionRow(definition('catalog'), 'c1', false).status).toBe('active');
  });
});
