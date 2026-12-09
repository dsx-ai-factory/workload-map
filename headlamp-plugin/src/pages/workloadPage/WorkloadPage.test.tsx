// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render } from '@testing-library/react';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { viewProps, mounts, routeParams } = vi.hoisted(() => ({
  viewProps: [] as any[],
  mounts: { count: 0 },
  routeParams: { current: {} as Record<string, string> },
}));

vi.mock('react-router-dom', () => ({ useParams: () => routeParams.current }));
vi.mock('../../components/workloadView/WorkloadView', () => ({
  WorkloadView: (props: any) => {
    viewProps.push(props);
    useEffect(() => {
      mounts.count += 1;
    }, []);
    return null;
  },
}));

import { WorkloadPage } from './WorkloadPage';

const params = {
  clusterName: 'prod',
  group: '_',
  version: 'v1',
  kind: 'Node',
  namespace: '_',
  name: 'node-1',
};

beforeEach(() => {
  viewProps.length = 0;
  mounts.count = 0;
  routeParams.current = params;
});

describe('WorkloadPage', () => {
  // The address carries "_" for an empty group and namespace.
  it('hands the view the reference decoded from the address', () => {
    render(<WorkloadPage />);

    expect(viewProps.slice(-1)[0].workload).toEqual({
      cluster: 'prod',
      group: '',
      version: 'v1',
      kind: 'Node',
      namespace: '',
      name: 'node-1',
    });
  });

  // Discovery is per cluster, so a view kept across a cluster change would
  // read the previous cluster's answers for a render.
  it('mounts the view afresh when the cluster changes', () => {
    const { rerender } = render(<WorkloadPage />);

    routeParams.current = { ...params, clusterName: 'dev' };
    rerender(<WorkloadPage />);

    expect(mounts.count).toBe(2);
    expect(viewProps.slice(-1)[0].workload.cluster).toBe('dev');
  });

  it('keeps the view mounted when only the workload changes', () => {
    const { rerender } = render(<WorkloadPage />);

    routeParams.current = { ...params, name: 'node-2' };
    rerender(<WorkloadPage />);

    expect(mounts.count).toBe(1);
    expect(viewProps.slice(-1)[0].workload.name).toBe('node-2');
  });
});
