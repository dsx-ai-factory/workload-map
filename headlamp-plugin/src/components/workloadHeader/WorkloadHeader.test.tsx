// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useGet, kartaGet } = vi.hoisted(() => ({ useGet: vi.fn(), kartaGet: vi.fn() }));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { ResourceClasses: { CustomResourceDefinition: { useGet } } },
  Router: {
    createRouteURL: (routeName: string, params: any) =>
      `/c/${params.cluster}/${routeName}/${params.crd}/${params.namespace}/${params.crName}`,
  },
}));
vi.mock('react-router-dom', () => ({
  Link: ({ to, children }: any) => <a href={to}>{children}</a>,
}));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  SectionBox: ({ children }: any) => <div>{children}</div>,
  DateLabel: ({ date }: any) => <time>{date}</time>,
  ViewButton: ({ item }: any) => <button data-cluster={item.cluster}>YAML</button>,
  Link: ({ routeName, params, search, children }: any) => (
    <a href="/link" data-route={routeName} data-params={JSON.stringify(params ?? search)}>
      {children}
    </a>
  ),
}));
vi.mock('../../lib/karta/definitions', () => ({ KartaCR: { useGet: kartaGet } }));
vi.mock('../dataTable/cells/StatusCell', () => ({
  StatusCell: ({ items }: any) => <span>{items.map((item: any) => item.label).join(',')}</span>,
}));

import type { Definition } from '../../lib/karta/definitions';
import { WorkloadHeader } from './WorkloadHeader';

function definition(origin: 'cluster' | 'catalog'): Definition {
  return {
    origin,
    rootKind: { group: 'kubeflow.org', version: 'v1', kind: 'PyTorchJob' },
    karta: { apiVersion: 'run.ai/v1alpha1', kind: 'Karta', metadata: { name: 'pytorchjob' } },
  };
}

const metadata = {
  name: 'bert-training',
  namespace: 'ml',
  uid: 'uid-1',
  creationTimestamp: '2026-08-01T00:00:00Z',
};

// Shaped like a KubeObject rebuilt by a watch event: apiVersion exists only in
// the raw object, and the cluster is gone.
const workload = {
  metadata,
  jsonData: { apiVersion: 'kubeflow.org/v1', kind: 'PyTorchJob', metadata },
};

function renderHeader(origin: 'cluster' | 'catalog' = 'cluster', phases = ['Running']) {
  return render(
    <WorkloadHeader
      workload={workload}
      cluster="prod"
      definition={definition(origin)}
      plural="pytorchjobs"
      phases={phases}
    />
  );
}

function renderMapKind(group: string, kind: string) {
  return render(
    <WorkloadHeader
      workload={workload}
      cluster="prod"
      definition={{
        origin: 'catalog',
        rootKind: { group, version: 'v1', kind },
        karta: { apiVersion: 'run.ai/v1alpha1', kind: 'Karta', metadata: { name: 'x' } },
      }}
      plural="deployments"
      phases={['Running']}
    />
  );
}

beforeEach(() => {
  useGet.mockReset();
  kartaGet.mockReset();
  kartaGet.mockReturnValue([{ metadata: { name: 'pytorchjob' } }, null]);
  // Every CRD is readable unless a test says otherwise.
  useGet.mockImplementation((name: string) => [{ metadata: { name } }, null]);
});

describe('WorkloadHeader', () => {
  it('shows the name, namespace, status and age in the title line', () => {
    renderHeader('cluster', ['Running', 'Degraded']);

    expect(screen.getByRole('heading', { name: 'bert-training' })).toBeTruthy();
    expect(screen.getByText('ml')).toBeTruthy();
    expect(screen.getByText('Degraded,Running')).toBeTruthy();
    expect(screen.getByText('2026-08-01T00:00:00Z')).toBeTruthy();
  });

  it('does not repeat the name or namespace on the meta line', () => {
    renderHeader();

    const meta = screen.getByLabelText('Workload details');

    expect(meta.textContent).not.toContain('bert-training');
    expect(meta.textContent).not.toContain('ml');
  });

  it('shows the kind, apiVersion and definition on the meta line', () => {
    renderHeader();

    const meta = screen.getByLabelText('Workload details');

    expect(meta.textContent).toContain('PyTorchJob (kubeflow.org/v1)');
    expect(meta.textContent).toContain('pytorchjob');
  });

  // The address names the workload's cluster alone: with several clusters
  // selected, Headlamp's own link would name them all ("east+west").
  it('links a cluster definition to its Karta CR page on the workload cluster', () => {
    renderHeader('cluster');

    const link = screen.getByRole('link', { name: 'pytorchjob' });

    expect(link.getAttribute('href')).toBe('/c/prod/customresource/kartas.run.ai/-/pytorchjob');
  });

  // A user who may read the workload but not kartas.run.ai would land on
  // Headlamp's error page, so the name stays text until the CR has been read.
  it.each([
    ['is denied', [null, { status: 403 }]],
    ['has not loaded', [null, null]],
  ])('leaves a cluster definition unlinked while the Karta CR %s', (_case, result) => {
    kartaGet.mockReturnValue(result);

    renderHeader('cluster');

    expect(screen.queryByRole('link', { name: 'pytorchjob' })).toBeNull();
    expect(screen.getByLabelText('Workload details').textContent).toContain('pytorchjob');
  });

  // Headlamp's custom resource page reads the CRD before the CR, and that is
  // its own permission: a user who may read the CR alone would get Forbidden.
  it.each([
    ['is denied', [null, { status: 403 }]],
    ['has not loaded', [null, null]],
  ])('leaves a cluster definition unlinked while its CRD %s', (_case, result) => {
    useGet.mockImplementation((name: string) =>
      name === 'kartas.run.ai' ? result : [{ metadata: { name } }, null]
    );

    renderHeader('cluster');

    expect(screen.queryByRole('link', { name: 'pytorchjob' })).toBeNull();
    expect(screen.getByLabelText('Workload details').textContent).toContain('pytorchjob');
  });

  // The two CRDs are separate permissions: the workload's own CRD missing says
  // nothing about the Karta one.
  it('still links the definition when only the workload CRD is missing', () => {
    useGet.mockImplementation((name: string) =>
      name === 'kartas.run.ai' ? [{ metadata: { name } }, null] : [null, { status: 404 }]
    );

    renderHeader('cluster');

    expect(screen.getByRole('link', { name: 'pytorchjob' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Native resource' })).toBeNull();
  });

  // A catalog definition is not a CR on the cluster, so there is nothing to
  // open.
  it('leaves a catalog definition unlinked', () => {
    renderHeader('catalog');

    expect(screen.queryByRole('link', { name: 'pytorchjob' })).toBeNull();
    expect(screen.getByLabelText('Workload details').textContent).toContain('embedded catalog');
  });

  it('links the native resource and the YAML', () => {
    renderHeader();

    const native = screen.getByRole('link', { name: 'Native resource' });

    expect(native.getAttribute('href')).toBe(
      '/c/prod/customresource/pytorchjobs.kubeflow.org/ml/bert-training'
    );
    expect(screen.getByRole('button', { name: 'YAML' })).toBeTruthy();
  });

  // The map starts with its Workloads sources on and a link cannot switch
  // another on, so a kind outside them would open a map without the workload.
  it('links a kind the map shows by default to the map, selecting the workload', () => {
    renderMapKind('apps', 'Deployment');

    const map = screen.getByRole('link', { name: 'Show in Map' });

    expect(JSON.parse(map.getAttribute('data-params')!)).toEqual({ node: 'uid-1' });
  });

  it('has no map link for a kind the map does not show by default', () => {
    renderHeader();

    expect(screen.queryByRole('link', { name: 'Show in Map' })).toBeNull();
  });

  // After a watch event the object no longer carries its cluster, and Headlamp
  // would fall back to the first selected one.
  it('keeps the workload cluster for the Map link and the YAML view', () => {
    renderHeader();

    expect(screen.getByRole('button', { name: 'YAML' }).getAttribute('data-cluster')).toBe('prod');
  });

  it('omits the native link when the kind has no CRD on the cluster', () => {
    useGet.mockReturnValue([null, { status: 404 }]);

    renderHeader();

    expect(screen.queryByRole('link', { name: 'Native resource' })).toBeNull();
  });

  // A core kind has an empty group and no CRD, so asking for "pods." could only
  // return a 404.
  it('does not look up a CRD for a core kind', () => {
    render(
      <WorkloadHeader
        workload={workload}
        cluster="prod"
        definition={{
          origin: 'catalog',
          rootKind: { group: '', version: 'v1', kind: 'Pod' },
          karta: { apiVersion: 'run.ai/v1alpha1', kind: 'Karta', metadata: { name: 'pod' } },
        }}
        plural="pods"
        phases={['Running']}
      />
    );

    expect(useGet).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'Native resource' })).toBeNull();
  });
});
