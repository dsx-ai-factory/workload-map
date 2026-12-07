// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  DateLabel: () => null,
}));
vi.mock('../dataTable/TextFilter', () => ({ TextFilter: () => null }));
vi.mock('../dataTable/SelectFilter', () => ({ SelectFilter: () => null }));
vi.mock('../dataTable/cells/StatusCell', () => ({ StatusCell: () => null }));
vi.mock('./WorkloadNameLink', () => ({
  WorkloadNameLink: ({ workload }: any) => <span data-workload={JSON.stringify(workload)} />,
}));

import { buildWorkloadColumns } from './columns';

describe('workload column', () => {
  // The row names the API group apiGroup, while the reference the link needs
  // calls it group: a swap here sends every name to the wrong route.
  it('builds the workload reference from the row fields', () => {
    const column = buildWorkloadColumns(false).find(c => c.id === 'workload')!;
    const row = {
      cluster: 'prod',
      apiGroup: 'kubeflow.org',
      version: 'v1',
      kind: 'PyTorchJob',
      namespace: 'ml',
      name: 'bert',
    };

    const { container } = render(<>{(column.Cell as any)({ row: { original: row } })}</>);

    expect(
      JSON.parse(container.querySelector('[data-workload]')!.getAttribute('data-workload')!)
    ).toEqual({
      cluster: 'prod',
      group: 'kubeflow.org',
      version: 'v1',
      kind: 'PyTorchJob',
      namespace: 'ml',
      name: 'bert',
    });
  });
});
