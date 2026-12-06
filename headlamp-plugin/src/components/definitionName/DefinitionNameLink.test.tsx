// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { crdGet, kartaGet } = vi.hoisted(() => ({ crdGet: vi.fn(), kartaGet: vi.fn() }));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { ResourceClasses: { CustomResourceDefinition: { useGet: crdGet } } },
}));
vi.mock('../../lib/karta/definitions', () => ({
  KARTA_CRD_NAME: 'kartas.run.ai',
  KartaCR: { useGet: kartaGet },
}));
vi.mock('../routeLink/RouteLink', () => ({
  RouteLink: ({ routeName, params, cluster, children }: any) => (
    <a
      href="/link"
      data-route={routeName}
      data-cluster={cluster}
      data-params={JSON.stringify(params)}
    >
      {children}
    </a>
  ),
}));

import { ClusterDefinitionName, DefinitionNameLink } from './DefinitionNameLink';
import { KartaCRDContext } from './KartaCRDContext';

const loaded = [{ metadata: { name: 'x' } }, null];

beforeEach(() => {
  crdGet.mockReset();
  kartaGet.mockReset();
});

describe('DefinitionNameLink', () => {
  const renderIn = (readable: string[], cluster = 'prod') =>
    render(
      <KartaCRDContext.Provider value={new Set(readable)}>
        <DefinitionNameLink cluster={cluster} name="pytorchjob" />
      </KartaCRDContext.Provider>
    );

  it('links to the custom resource page of the Karta CR on the given cluster', () => {
    renderIn(['prod']);

    const link = screen.getByRole('link', { name: 'pytorchjob' });
    expect(link.getAttribute('data-route')).toBe('customresource');
    expect(link.getAttribute('data-cluster')).toBe('prod');
    // The Karta CR is cluster-scoped, which the route writes as "-".
    expect(JSON.parse(link.getAttribute('data-params')!)).toEqual({
      crd: 'kartas.run.ai',
      namespace: '-',
      crName: 'pytorchjob',
    });
  });

  // The table reads the CRD once per cluster. A row makes no request of its own.
  it('reads nothing itself', () => {
    renderIn(['prod']);

    expect(crdGet).not.toHaveBeenCalled();
    expect(kartaGet).not.toHaveBeenCalled();
  });

  it.each([
    ['no cluster has been read', []],
    ['only another cluster has been read', ['other']],
  ])('stays plain text when %s', (_case, readable) => {
    const { container } = renderIn(readable);

    expect(screen.queryByRole('link')).toBeNull();
    expect(container.textContent).toBe('pytorchjob');
  });

  it('turns into a link when the table reports its cluster as read', () => {
    const view = renderIn([]);
    expect(screen.queryByRole('link')).toBeNull();

    view.rerender(
      <KartaCRDContext.Provider value={new Set(['prod'])}>
        <DefinitionNameLink cluster="prod" name="pytorchjob" />
      </KartaCRDContext.Provider>
    );

    expect(screen.getByRole('link', { name: 'pytorchjob' })).toBeTruthy();
  });
});

describe('ClusterDefinitionName', () => {
  it('links once both the Karta CR and its CRD have been read', () => {
    kartaGet.mockReturnValue(loaded);
    crdGet.mockReturnValue(loaded);

    render(<ClusterDefinitionName cluster="prod" name="pytorchjob" />);

    expect(screen.getByRole('link', { name: 'pytorchjob' })).toBeTruthy();
    expect(kartaGet).toHaveBeenCalledWith('pytorchjob', undefined, { cluster: 'prod' });
    expect(crdGet).toHaveBeenCalledWith('kartas.run.ai', undefined, { cluster: 'prod' });
  });

  it.each([
    ['the CR is denied', [null, { status: 403 }], loaded],
    ['the CR has not loaded', [null, null], loaded],
    ['the CRD is denied', loaded, [null, { status: 403 }]],
    ['the CRD has not loaded', loaded, [null, null]],
  ])('stays plain text when %s', (_case, cr, crd) => {
    kartaGet.mockReturnValue(cr);
    crdGet.mockReturnValue(crd);

    const { container } = render(<ClusterDefinitionName cluster="prod" name="pytorchjob" />);

    expect(screen.queryByRole('link')).toBeNull();
    expect(container.textContent).toBe('pytorchjob');
  });
});
