// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { launch, drawerState } = vi.hoisted(() => ({
  launch: vi.fn(),
  drawerState: { enabled: false },
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({ Activity: { launch } }));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  Link: ({ routeName, params, activeCluster, children }: any) => (
    <a
      href="/link"
      data-route={routeName}
      data-params={JSON.stringify(params)}
      data-cluster={activeCluster}
    >
      {children}
    </a>
  ),
}));
vi.mock('react-redux', () => ({
  useSelector: (select: any) =>
    select({ drawerMode: { isDetailDrawerEnabled: drawerState.enabled } }),
}));
vi.mock('../workloadView/WorkloadView', () => ({ WorkloadView: () => null }));

import { WorkloadView } from '../workloadView/WorkloadView';
import { WorkloadNameLink } from './WorkloadNameLink';

const workload = {
  cluster: 'prod',
  group: 'kubeflow.org',
  version: 'v1',
  kind: 'PyTorchJob',
  namespace: 'ml',
  name: 'bert',
};

beforeEach(() => {
  launch.mockReset();
  drawerState.enabled = false;
});

describe('WorkloadNameLink', () => {
  // Activity dedups on the id, so workloads that differ only in group, version
  // or namespace must not share one.
  it.each([
    ['group', { group: 'other.io' }],
    ['version', { version: 'v2' }],
    ['namespace', { namespace: 'prod' }],
    ['cluster', { cluster: 'dev' }],
  ])('gives workloads that differ in %s their own drawer id', (_field, change) => {
    drawerState.enabled = true;
    const { unmount } = render(<WorkloadNameLink workload={workload} />);
    fireEvent.click(screen.getByRole('button', { name: 'bert' }));
    unmount();
    render(<WorkloadNameLink workload={{ ...workload, ...change }} />);
    fireEvent.click(screen.getByRole('button', { name: 'bert' }));

    expect(launch.mock.calls[0][0].id).not.toBe(launch.mock.calls[1][0].id);
  });

  it('links to the detail page when the drawer is off', () => {
    render(<WorkloadNameLink workload={workload} />);

    const link = screen.getByRole('link', { name: 'bert' });

    expect(link.getAttribute('data-route')).toBe('karta-workload');
    expect(link.getAttribute('data-cluster')).toBe('prod');
    expect(JSON.parse(link.getAttribute('data-params')!)).toEqual({
      clusterName: 'prod',
      group: 'kubeflow.org',
      version: 'v1',
      kind: 'PyTorchJob',
      namespace: 'ml',
      name: 'bert',
    });
    expect(launch).not.toHaveBeenCalled();
  });

  it('opens the workload in a temporary side drawer when the drawer is on', () => {
    drawerState.enabled = true;
    render(<WorkloadNameLink workload={workload} />);

    fireEvent.click(screen.getByRole('button', { name: 'bert' }));

    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch.mock.calls[0][0]).toMatchObject({
      location: 'split-right',
      temporary: true,
      cluster: 'prod',
      title: 'PyTorchJob bert',
    });
  });

  // The drawer shows whatever the content renders, so it has to be the view of
  // this workload and not of another.
  it('renders the view of the clicked workload as the drawer content', () => {
    drawerState.enabled = true;
    render(<WorkloadNameLink workload={workload} />);

    fireEvent.click(screen.getByRole('button', { name: 'bert' }));

    const { content, id } = launch.mock.calls[0][0];
    expect(content.type).toBe(WorkloadView);
    expect(content.props.workload).toEqual(workload);
    expect(id).toContain('prod/kubeflow.org/v1/PyTorchJob/ml/bert');
  });
});
