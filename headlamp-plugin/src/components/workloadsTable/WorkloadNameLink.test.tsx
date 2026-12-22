// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { launch, close, drawerState, selected } = vi.hoisted(() => ({
  launch: vi.fn(),
  close: vi.fn(),
  drawerState: { enabled: false },
  selected: { current: ['prod'] as string[] },
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  Activity: { launch, close },
  K8s: { useSelectedClusters: () => selected.current },
  Router: {
    createRouteURL: (routeName: string, params: any) =>
      `/c/${params.cluster}/${routeName}/${params.group}/${params.version}/${params.kind}/${params.namespace}/${params.name}`,
  },
}));
// Stands in for the router's link: like the real one, it navigates (here, marks
// it) on a plain click that nothing prevented.
vi.mock('react-router-dom', () => ({
  Link: ({ to, onClick, children }: any) => (
    <a href={to} onClick={onClick}>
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
  close.mockReset();
  drawerState.enabled = false;
  selected.current = ['prod'];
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
    fireEvent.click(screen.getByRole('link', { name: 'bert' }));
    unmount();
    render(<WorkloadNameLink workload={{ ...workload, ...change }} />);
    fireEvent.click(screen.getByRole('link', { name: 'bert' }));

    expect(launch.mock.calls[0][0].id).not.toBe(launch.mock.calls[1][0].id);
  });

  it('links to the detail page when the drawer is off', () => {
    render(<WorkloadNameLink workload={workload} />);

    const link = screen.getByRole('link', { name: 'bert' });

    expect(link.getAttribute('href')).toBe(
      '/c/prod/workload-map-workload/kubeflow.org/v1/PyTorchJob/ml/bert'
    );
    fireEvent.click(link);
    expect(launch).not.toHaveBeenCalled();
  });

  // Headlamp builds the cluster segment this way: the workload's cluster first,
  // then the rest of the selection, so the page keeps the cluster choice.
  it('puts the workload cluster first, then the other selected clusters', () => {
    selected.current = ['west', 'prod', 'east'];

    render(<WorkloadNameLink workload={workload} />);

    expect(screen.getByRole('link', { name: 'bert' }).getAttribute('href')).toContain(
      '/c/prod+west+east/'
    );
  });

  // Copy Link Address and Open Link in New Tab need an href, so the drawer
  // mode keeps one.
  it('keeps the page address as the href when the drawer is on', () => {
    drawerState.enabled = true;

    render(<WorkloadNameLink workload={workload} />);

    expect(screen.getByRole('link', { name: 'bert' }).getAttribute('href')).toBe(
      '/c/prod/workload-map-workload/kubeflow.org/v1/PyTorchJob/ml/bert'
    );
  });

  it('stops the navigation of a plain click that opens the drawer', () => {
    drawerState.enabled = true;
    render(<WorkloadNameLink workload={workload} />);

    const notPrevented = fireEvent.click(screen.getByRole('link', { name: 'bert' }));

    expect(notPrevented).toBe(false);
  });

  // A new tab is the browser's to open, and the drawer would swallow it.
  it.each([
    ['ctrl', { ctrlKey: true }],
    ['cmd', { metaKey: true }],
    ['shift', { shiftKey: true }],
    ['alt', { altKey: true }],
    ['middle', { button: 1 }],
  ])('leaves a %s click to the browser', (_key, init) => {
    drawerState.enabled = true;
    render(<WorkloadNameLink workload={workload} />);

    const notPrevented = fireEvent.click(screen.getByRole('link', { name: 'bert' }), init);

    expect(notPrevented).toBe(true);
    expect(launch).not.toHaveBeenCalled();
  });

  it('opens the workload in a temporary side drawer when the drawer is on', () => {
    drawerState.enabled = true;
    render(<WorkloadNameLink workload={workload} />);

    fireEvent.click(screen.getByRole('link', { name: 'bert' }));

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

    fireEvent.click(screen.getByRole('link', { name: 'bert' }));

    const { content, id } = launch.mock.calls[0][0];
    expect(content.type).toBe(WorkloadView);
    expect(content.props.workload).toEqual(workload);
    expect(id).toContain('prod/kubeflow.org/v1/PyTorchJob/ml/bert');
  });

  // The way back from the drawer closes it, and it has to be this one: closing
  // another workload's drawer would leave this one open.
  it('gives the drawer content a way back that closes its own activity', () => {
    drawerState.enabled = true;
    render(<WorkloadNameLink workload={workload} />);
    fireEvent.click(screen.getByRole('link', { name: 'bert' }));

    const { content, id } = launch.mock.calls[0][0];
    content.props.onBack();

    expect(close).toHaveBeenCalledWith(id);
  });
});
