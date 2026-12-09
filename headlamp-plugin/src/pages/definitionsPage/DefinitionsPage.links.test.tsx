// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement, useEffect, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { clustersRef, api, crdRequests, definitionsAttempts } = vi.hoisted(() => ({
  clustersRef: { current: ['west'] as string[] },
  api: {
    definitionsOk: {} as Record<string, boolean>,
    crd: {} as Record<string, 'ok' | 503 | 403 | 404>,
    // Whether the access reviews of a cluster fail.
    accessFails: {} as Record<string, boolean>,
    // The engine fails to load until this many attempts have been made.
    engineFailsUntil: 0,
  },
  crdRequests: [] as string[],
  definitionsAttempts: [] as number[],
}));

vi.mock('../../hooks/useClusters/useClusters', () => ({ useClusters: () => clustersRef.current }));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  SectionBox: ({ children }: any) => <div>{children}</div>,
  SectionHeader: () => null,
  DateLabel: () => null,
}));
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: {
    crd: {
      makeCustomResourceClass: () => ({
        getAuthorization: (_verb: string, _attrs: unknown, cluster: string) =>
          api.accessFails[cluster]
            ? Promise.reject(new Error('HTTP 503'))
            : Promise.resolve({ status: { allowed: true } }),
      }),
    },
    ResourceClasses: {
      CustomResourceDefinition: {
        useGet: (...args: any[]) => crdGet(...(args as [any, any, any])),
      },
    },
  },
}));
vi.mock('../../components/dataTable/cells/InstancesCell', () => ({ InstancesCell: () => null }));
vi.mock('../../components/dataTable/cells/StatusCell', () => ({ StatusCell: () => null }));
vi.mock('../../components/dataTable/SelectFilter', () => ({ SelectFilter: () => null }));
vi.mock('../../components/routeLink/RouteLink', () => ({
  RouteLink: ({ cluster, children }: any) => (
    <a href="/link" data-cluster={cluster}>
      {children}
    </a>
  ),
}));
vi.mock('../../components/dataTable/DataTable', () => ({
  DataTable: ({ data, columns }: any) => {
    const nameColumn = columns.find((column: any) => column.id === 'name');
    return (
      <ul>
        {(data ?? []).map((row: any) => (
          <li key={row.id}>{createElement(nameColumn.Cell, { row: { original: row } })}</li>
        ))}
      </ul>
    );
  },
}));

const errors = new Map<string, Error>();
const failure = (cluster: string, status: number) => {
  const key = `${cluster}/${status}`;
  if (!errors.has(key)) {
    errors.set(key, Object.assign(new Error(`HTTP ${status}`), { status }));
  }
  return errors.get(key)!;
};

// Headlamp's useGet is a query: it asks when a component mounts and keeps its
// answer, failed or not, for as long as that component stays mounted. Only a
// new mount asks again.
function crdGet(_name: string, _namespace: undefined, { cluster }: { cluster: string }) {
  const [result, setResult] = useState<[unknown, unknown]>([null, null]);
  useEffect(() => {
    crdRequests.push(cluster);
    const answer = api.crd[cluster];
    setResult(
      answer === 'ok'
        ? [{ metadata: { name: 'kartas.run.ai' } }, null]
        : [null, failure(cluster, answer)]
    );
  }, [cluster]);
  return result;
}

const DISCOVERY = {
  served: new Map(),
  failedGroupVersions: new Set<string>(),
  groupVersionErrors: new Map(),
  answeredGroupVersions: new Set<string>(),
  loading: false,
  error: null,
};
vi.mock('../../hooks/useKartaWasm/useKartaWasm', () => ({
  useKartaWasm: (attempt = 0) => ({
    karta: null,
    error: attempt < api.engineFailsUntil ? new Error('wasm load failed') : null,
    loading: false,
  }),
}));
vi.mock('../../hooks/useServedKinds/useServedKinds', () => ({ useServedKinds: () => DISCOVERY }));

const listed = (name: string, origin: 'cluster' | 'catalog') => ({
  origin,
  status: 'active' as const,
  rootKind: { group: 'kubeflow.org', version: 'v1', kind: name },
  karta: {
    apiVersion: 'run.ai/v1alpha1',
    kind: 'Karta',
    metadata: { name, resourceVersion: '1' },
    spec: { structureDefinition: { rootComponent: { name } } },
  },
});
const CATALOG = [listed('jobset', 'catalog')];
const WITH_CLUSTER = [listed('jobset', 'catalog'), listed('pytorchjob', 'cluster')];
vi.mock('../../hooks/useKartaDefinitions/useKartaDefinitions', () => ({
  useKartaDefinitions: (cluster: string, attempt = 0) => {
    definitionsAttempts.push(attempt);
    return api.definitionsOk[cluster]
      ? {
          listed: WITH_CLUSTER,
          crdMissing: false,
          loading: false,
          statusPending: false,
          error: null,
        }
      : {
          listed: CATALOG,
          crdMissing: false,
          loading: false,
          statusPending: false,
          error: failure(cluster, 503),
        };
  },
}));

import { DefinitionsPage } from './DefinitionsPage';

const retry = () => fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
const requestsTo = (cluster: string) =>
  crdRequests.filter(requested => requested === cluster).length;

beforeEach(() => {
  clustersRef.current = ['west'];
  api.definitionsOk = { west: true, east: true };
  api.crd = { west: 'ok', east: 'ok' };
  api.accessFails = {};
  crdRequests.length = 0;
  definitionsAttempts.length = 0;
  api.engineFailsUntil = 0;
});

describe('DefinitionsPage links after a failed read', () => {
  it('reads the Karta CRD again on Retry and links the names once it answers', async () => {
    api.definitionsOk.west = false;
    api.crd.west = 503;
    render(<DefinitionsPage />);
    await screen.findByRole('button', { name: 'Retry' });
    expect(requestsTo('west')).toBe(1);

    api.definitionsOk.west = true;
    api.crd.west = 'ok';
    retry();

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull());
    expect(requestsTo('west')).toBe(2);
    expect(await screen.findByRole('link', { name: 'pytorchjob' })).toBeTruthy();
  });

  it('offers Retry when only the Karta CRD read failed, and links the names after it', async () => {
    api.crd.west = 503;
    render(<DefinitionsPage />);

    expect(await screen.findByText(/west: HTTP 503/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'pytorchjob' })).toBeNull();

    api.crd.west = 'ok';
    retry();

    expect(await screen.findByRole('link', { name: 'pytorchjob' })).toBeTruthy();
    expect(requestsTo('west')).toBe(2);
    expect(Math.max(...definitionsAttempts)).toBe(0);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull());
  });

  it('reads again only on the cluster that failed', async () => {
    clustersRef.current = ['west', 'east'];
    api.crd.west = 503;
    render(<DefinitionsPage />);
    await screen.findByRole('button', { name: 'Retry' });
    expect(requestsTo('east')).toBe(1);

    api.crd.west = 'ok';
    retry();

    await waitFor(() => expect(requestsTo('west')).toBe(2));
    expect(requestsTo('east')).toBe(1);
  });

  it.each([[403], [404]] as const)('stays quiet when the Karta CRD answers %s', async status => {
    api.crd.west = status;
    render(<DefinitionsPage />);

    await waitFor(() => expect(requestsTo('west')).toBe(1));
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('link', { name: 'pytorchjob' })).toBeNull();
  });

  it('shows no alert and no Retry when everything is read', async () => {
    render(<DefinitionsPage />);

    expect(await screen.findByRole('link', { name: 'pytorchjob' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(requestsTo('west')).toBe(1);
  });

  it('offers Retry when an access check failed, and links the name once it is asked again', async () => {
    api.accessFails.west = true;
    render(<DefinitionsPage />);

    expect(await screen.findByText(/Unable to link definition names on cluster west/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'pytorchjob' })).toBeNull();

    api.accessFails.west = false;
    retry();

    expect(await screen.findByRole('link', { name: 'pytorchjob' })).toBeTruthy();
    // Only the checks were asked again: the CRD was read once and the definitions never reloaded.
    expect(requestsTo('west')).toBe(2);
    expect(Math.max(...definitionsAttempts)).toBe(0);
  });

  // The real rows hook, so the catalog is read again only if Retry actually
  // gets the fetchers to mount.
  it('shows the engine error without reading definitions, then recovers on Retry', async () => {
    api.engineFailsUntil = 1;
    render(<DefinitionsPage />);

    expect(screen.getByText('The Karta engine failed to load')).toBeTruthy();
    expect(definitionsAttempts).toHaveLength(0);

    retry();

    expect(await screen.findByRole('link', { name: 'pytorchjob' })).toBeTruthy();
    expect(screen.queryByText('The Karta engine failed to load')).toBeNull();
    expect(definitionsAttempts.length).toBeGreaterThan(0);
  });
});
