// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const { viewProps } = vi.hoisted(() => ({ viewProps: [] as any[] }));

vi.mock('react-router-dom', () => ({
  useParams: () => ({
    clusterName: 'prod',
    group: '_',
    version: 'v1',
    kind: 'Node',
    namespace: '_',
    name: 'node-1',
  }),
}));
vi.mock('../../components/workloadView/WorkloadView', () => ({
  WorkloadView: (props: any) => {
    viewProps.push(props);
    return null;
  },
}));

import { WorkloadPage } from './WorkloadPage';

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
});
