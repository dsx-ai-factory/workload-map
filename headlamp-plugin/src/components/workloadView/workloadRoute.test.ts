// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import {
  fromWorkloadRouteParams,
  toWorkloadRouteParams,
  WORKLOAD_ROUTE_PATH,
  workloadKey,
} from './workloadRoute';

describe('workload route params', () => {
  it('round-trips a namespaced workload', () => {
    const ref = {
      cluster: 'prod',
      group: 'kubeflow.org',
      version: 'v1',
      kind: 'PyTorchJob',
      namespace: 'ml',
      name: 'bert',
    };

    expect(fromWorkloadRouteParams(toWorkloadRouteParams(ref))).toEqual(ref);
  });

  // A path segment cannot be empty, so a core group and a cluster-scoped
  // workload's namespace travel as a placeholder and come back empty.
  it('round-trips an empty group and namespace', () => {
    const ref = { cluster: 'c', group: '', version: 'v1', kind: 'Node', namespace: '', name: 'n1' };

    const params = toWorkloadRouteParams(ref);

    expect(params.group).toBe('_');
    expect(params.namespace).toBe('_');
    expect(fromWorkloadRouteParams(params)).toEqual(ref);
  });

  // createRouteURL fills the path from these keys, so a segment renamed on one
  // side leaves the link unresolved.
  it('has a path segment for every param and a param for every segment', () => {
    const segments = WORKLOAD_ROUTE_PATH.split('/')
      .filter(segment => segment.startsWith(':'))
      .map(segment => segment.slice(1));
    const params = toWorkloadRouteParams({
      cluster: 'c',
      group: 'g',
      version: 'v1',
      kind: 'K',
      namespace: 'n',
      name: 'x',
    });

    expect([...segments].sort()).toEqual(Object.keys(params).sort());
  });

  it('names the cluster clusterName, which Headlamp does not read as its own', () => {
    expect(
      Object.keys(
        toWorkloadRouteParams({
          cluster: 'c',
          group: 'g',
          version: 'v1',
          kind: 'K',
          namespace: 'n',
          name: 'x',
        })
      )
    ).not.toContain('cluster');
  });
});

describe('workloadKey', () => {
  const ref = {
    cluster: 'prod',
    group: 'kubeflow.org',
    version: 'v1',
    kind: 'PyTorchJob',
    namespace: 'ml',
    name: 'bert',
  };

  // The key tells two workloads apart in the drawer and in the view, so a field
  // left out would make different workloads share one.
  it.each([
    ['cluster', { cluster: 'dev' }],
    ['group', { group: 'other.io' }],
    ['version', { version: 'v2' }],
    ['kind', { kind: 'TFJob' }],
    ['namespace', { namespace: 'prod' }],
    ['name', { name: 'other' }],
  ])('differs when only the %s differs', (_field, change) => {
    expect(workloadKey({ ...ref, ...change })).not.toBe(workloadKey(ref));
  });

  it('is the same for the same workload', () => {
    expect(workloadKey({ ...ref })).toBe(workloadKey(ref));
  });
});
