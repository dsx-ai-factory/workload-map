// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useGet, kartaGet } = vi.hoisted(() => ({ useGet: vi.fn(), kartaGet: vi.fn() }));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { ResourceClasses: { CustomResourceDefinition: { useGet } } },
}));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  SectionBox: ({ children }: any) => <div>{children}</div>,
  DateLabel: ({ date }: any) => <time>{date}</time>,
  ViewButton: () => <button>YAML</button>,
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

// Shaped like a KubeObject: cluster and metadata are getters, but apiVersion
// exists only in the raw object.
const workload = {
  cluster: 'prod',
  metadata,
  jsonData: { apiVersion: 'kubeflow.org/v1', kind: 'PyTorchJob', metadata },
};

function renderHeader(origin: 'cluster' | 'catalog' = 'cluster', phases = ['Running']) {
  return render(
    <WorkloadHeader
      workload={workload}
      definition={definition(origin)}
      plural="pytorchjobs"
      phases={phases}
    />
  );
}

beforeEach(() => {
  useGet.mockReset();
  kartaGet.mockReset();
  kartaGet.mockReturnValue([{ metadata: { name: 'pytorchjob' } }, null]);
  useGet.mockReturnValue([{ metadata: { name: 'pytorchjobs.kubeflow.org' } }, null]);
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

  it('links a cluster definition to its Karta CR page', () => {
    renderHeader('cluster');

    const link = screen.getByRole('link', { name: 'pytorchjob' });

    expect(link.getAttribute('data-route')).toBe('customresource');
    expect(JSON.parse(link.getAttribute('data-params')!)).toEqual({
      crd: 'kartas.run.ai',
      namespace: '-',
      crName: 'pytorchjob',
    });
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

  // A catalog definition is not a CR on the cluster, so there is nothing to
  // open.
  it('leaves a catalog definition unlinked', () => {
    renderHeader('catalog');

    expect(screen.queryByRole('link', { name: 'pytorchjob' })).toBeNull();
    expect(screen.getByLabelText('Workload details').textContent).toContain('embedded catalog');
  });

  it('links the native resource, the YAML and the Map', () => {
    renderHeader();

    const native = screen.getByRole('link', { name: 'Native resource' });
    const map = screen.getByRole('link', { name: 'Show in Map' });

    expect(JSON.parse(native.getAttribute('data-params')!)).toEqual({
      crd: 'pytorchjobs.kubeflow.org',
      namespace: 'ml',
      crName: 'bert-training',
    });
    expect(JSON.parse(map.getAttribute('data-params')!)).toEqual({ node: 'uid-1' });
    expect(screen.getByRole('button', { name: 'YAML' })).toBeTruthy();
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
