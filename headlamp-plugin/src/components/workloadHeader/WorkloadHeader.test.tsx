// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useGet, kartaGet, viewItems, getAuthorization } = vi.hoisted(() => ({
  useGet: vi.fn(),
  getAuthorization: vi.fn(),
  kartaGet: vi.fn(),
  viewItems: [] as any[],
}));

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
  SectionBox: ({ children, backLink }: any) => (
    <div data-back-link={String(backLink)}>{children}</div>
  ),
  DateLabel: ({ date }: any) => <time>{date}</time>,
  Link: ({ routeName, params, search, activeCluster, children }: any) => (
    <a
      href="/link"
      data-route={routeName}
      data-cluster={activeCluster}
      data-params={JSON.stringify(params ?? search)}
    >
      {children}
    </a>
  ),
}));
vi.mock('../../lib/karta/definitions', () => ({
  KARTA_CRD_NAME: 'kartas.run.ai',
  KartaCR: { useGet: kartaGet },
}));
vi.mock('./YamlLink', () => ({
  YamlLink: ({ item }: any) => {
    viewItems.push(item);
    return <button data-cluster={item.cluster}>YAML</button>;
  },
}));
vi.mock('../dataTable/cells/StatusCell', () => ({
  StatusCell: ({ items }: any) => <span>{items.map((item: any) => item.label).join(',')}</span>,
}));

import type { Definition } from '../../lib/karta/definitions';
import { type HeaderWorkload, WorkloadHeader } from './WorkloadHeader';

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
  getAuthorization,
};

function headerElement(
  target: HeaderWorkload = workload,
  cluster = 'prod',
  origin: 'cluster' | 'catalog' = 'cluster',
  phases = ['Running']
) {
  return (
    <WorkloadHeader
      workload={target}
      cluster={cluster}
      definition={definition(origin)}
      plural="pytorchjobs"
      phases={phases}
    />
  );
}

function renderHeader(origin: 'cluster' | 'catalog' = 'cluster', phases = ['Running']) {
  return render(headerElement(workload, 'prod', origin, phases));
}

function renderMapKind(group: string, kind: string, target: HeaderWorkload = workload) {
  return render(
    <WorkloadHeader
      workload={target}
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
  viewItems.length = 0;
  getAuthorization.mockReset();
  // The user may get the workload unless a test says otherwise.
  getAuthorization.mockResolvedValue({ status: { allowed: true } });
  useGet.mockReset();
  kartaGet.mockReset();
  kartaGet.mockReturnValue([{ metadata: { name: 'pytorchjob' } }, null]);
  // Every CRD is readable unless a test says otherwise.
  useGet.mockImplementation((name: string) => [{ metadata: { name } }, null]);
});

describe('WorkloadHeader', () => {
  // A Stack's margin-based spacing indents an item that wraps; a flex gap does not.
  it('spaces the items of its rows with a gap, so none is indented when it wraps', () => {
    renderHeader();

    const title = screen.getByRole('heading', { name: 'bert-training' }).parentElement!;
    const meta = screen.getByLabelText('Workload details');

    [title, meta].forEach(row => {
      expect(getComputedStyle(row).gap).not.toBe('');
      [...row.children].forEach(item => {
        expect(getComputedStyle(item).marginLeft).not.toMatch(/^[1-9]/);
      });
    });
  });

  it('shows its children between the title line and the meta line', () => {
    render(
      <WorkloadHeader
        workload={workload}
        cluster="prod"
        definition={definition('cluster')}
        plural="pytorchjobs"
        phases={['Running']}
      >
        <div data-testid="tiles" />
      </WorkloadHeader>
    );

    const tiles = screen.getByTestId('tiles');
    const meta = screen.getByRole('group', { name: 'Workload details' });
    const title = screen.getByRole('heading', { level: 1 });
    expect(title.compareDocumentPosition(tiles) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tiles.compareDocumentPosition(meta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows a placeholder while the status is being evaluated', () => {
    render(
      <WorkloadHeader
        workload={workload}
        cluster="prod"
        definition={definition('cluster')}
        plural="pytorchjobs"
      />
    );

    expect(screen.getByTestId('status-loading')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Loading status');
  });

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

  it('hides the native resource link from a user who cannot get the workload', async () => {
    getAuthorization.mockResolvedValue({ status: { allowed: false } });

    renderHeader();

    await waitFor(() => expect(getAuthorization).toHaveBeenCalled());
    expect(screen.queryByRole('link', { name: 'Native resource' })).toBeNull();
    expect(screen.getByRole('button', { name: 'YAML' })).toBeTruthy();
  });

  it('hides the native resource link when the permission check fails', async () => {
    getAuthorization.mockRejectedValue(new Error('network'));

    renderHeader();

    await waitFor(() => expect(getAuthorization).toHaveBeenCalled());
    expect(screen.queryByRole('link', { name: 'Native resource' })).toBeNull();
  });

  // The check failing says nothing about the permission, so it is not kept as a
  // denial: a refresh that brings a new object asks again.
  it('asks again after a failed check once a refresh brings a new workload', async () => {
    getAuthorization.mockRejectedValueOnce(new Error('503'));
    const view = renderHeader();
    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('link', { name: 'Native resource' })).toBeNull();

    view.rerender(headerElement({ ...workload }));

    expect(await screen.findByRole('link', { name: 'Native resource' })).toBeTruthy();
    expect(getAuthorization).toHaveBeenCalledTimes(2);
  });

  // A permission answer slower than the refresh interval must not be thrown away
  // by the refreshes that arrive while it is pending.
  it('keeps a pending retry through later refreshes and shows the link when it answers', async () => {
    let answer: (review: unknown) => void = () => {};
    getAuthorization.mockRejectedValueOnce(new Error('503'));
    getAuthorization.mockReturnValueOnce(
      new Promise(resolve => {
        answer = resolve;
      })
    );
    const view = renderHeader();
    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(1));

    view.rerender(headerElement({ ...workload }));
    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(2));
    view.rerender(headerElement({ ...workload }));
    view.rerender(headerElement({ ...workload }));
    expect(getAuthorization).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('link', { name: 'Native resource' })).toBeNull();

    await act(async () => answer({ status: { allowed: true } }));

    expect(await screen.findByRole('link', { name: 'Native resource' })).toBeTruthy();
    expect(getAuthorization).toHaveBeenCalledTimes(2);
  });

  it('never shows the link of a workload on a cluster the user has moved to', async () => {
    let answerA: (review: unknown) => void = () => {};
    getAuthorization.mockReturnValueOnce(
      new Promise(resolve => {
        answerA = resolve;
      })
    );
    getAuthorization.mockReturnValueOnce(new Promise(() => {}));
    const view = renderHeader();
    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(1));

    view.rerender(headerElement(workload, 'other'));
    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(2));
    await act(async () => answerA({ status: { allowed: true } }));

    expect(screen.queryByRole('link', { name: 'Native resource' })).toBeNull();
  });

  // An authorizer that could not decide answers not allowed with an evaluation
  // error, which is not a denial.
  it('asks again when the authorizer could not decide, and shows the link once it does', async () => {
    getAuthorization.mockResolvedValueOnce({
      status: { allowed: false, evaluationError: 'authorization webhook timed out' },
    });
    const view = renderHeader();
    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.queryByRole('link', { name: 'Native resource' })).toBeNull();

    view.rerender(headerElement({ ...workload }));

    expect(await screen.findByRole('link', { name: 'Native resource' })).toBeTruthy();
    expect(getAuthorization).toHaveBeenCalledTimes(2);
  });

  it('keeps an explicit denial even when an evaluation error comes with it', async () => {
    getAuthorization.mockResolvedValue({
      status: { allowed: false, denied: true, evaluationError: 'one authorizer failed' },
    });
    const view = renderHeader();
    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(1));
    await act(async () => {});

    view.rerender(headerElement({ ...workload }));
    await act(async () => {});

    expect(getAuthorization).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('link', { name: 'Native resource' })).toBeNull();
  });

  it('sends one check per refreshed workload while every check fails', async () => {
    getAuthorization.mockRejectedValue(new Error('503'));
    const view = renderHeader();
    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(getAuthorization).toHaveBeenCalledTimes(1);

    for (let refresh = 2; refresh <= 4; refresh++) {
      view.rerender(headerElement({ ...workload }));
      await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(refresh));
      await act(async () => {});
      expect(getAuthorization).toHaveBeenCalledTimes(refresh);
    }
    expect(screen.queryByRole('link', { name: 'Native resource' })).toBeNull();
  });

  it('does not ask again after a failed check when nothing was refreshed', async () => {
    getAuthorization.mockRejectedValue(new Error('503'));
    const view = renderHeader();
    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(1));

    view.rerender(headerElement(workload));

    expect(getAuthorization).toHaveBeenCalledTimes(1);
  });

  it('keeps a confirmed denial through a refresh', async () => {
    getAuthorization.mockResolvedValue({ status: { allowed: false } });
    const view = renderHeader();
    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(1));

    view.rerender(headerElement({ ...workload }));

    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('link', { name: 'Native resource' })).toBeNull();
  });

  it('checks get on the workload with the reference cluster, once', async () => {
    renderHeader();

    await screen.findByRole('link', { name: 'Native resource' });

    expect(getAuthorization).toHaveBeenCalledTimes(1);
    expect(getAuthorization).toHaveBeenCalledWith('get');
    expect(viewItems.at(-1).cluster).toBe('prod');
  });

  // A new object from a refresh is the same workload: no second request.
  it('does not ask again when the same workload is refreshed', async () => {
    const view = renderHeader();
    await screen.findByRole('link', { name: 'Native resource' });

    view.rerender(headerElement({ ...workload }));

    expect(getAuthorization).toHaveBeenCalledTimes(1);
  });

  // The answer belongs to one cluster. After the cluster changes, the old
  // allowed result must not show the link while the new check is pending.
  it('does not reuse an allowed answer for the same workload on another cluster', async () => {
    const view = renderHeader();
    await screen.findByRole('link', { name: 'Native resource' });
    getAuthorization.mockReturnValue(new Promise(() => {}));

    view.rerender(headerElement(workload, 'other'));

    await waitFor(() => expect(getAuthorization).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('link', { name: 'Native resource' })).toBeNull();
  });

  it('links the native resource and the YAML', async () => {
    renderHeader();

    const native = await screen.findByRole('link', { name: 'Native resource' });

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

    expect(JSON.parse(map.getAttribute('data-params')!)).toEqual({
      node: 'uid-1',
      namespace: 'ml',
    });
  });

  it('leaves the namespace out of the map link for a workload without one', () => {
    const unnamespaced = {
      name: metadata.name,
      uid: metadata.uid,
      creationTimestamp: metadata.creationTimestamp,
    };
    renderMapKind('apps', 'Deployment', { ...workload, metadata: unnamespaced });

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
    renderMapKind('apps', 'Deployment');

    expect(screen.getByRole('button', { name: 'YAML' }).getAttribute('data-cluster')).toBe('prod');
    expect(screen.getByRole('link', { name: 'Show in Map' }).getAttribute('data-cluster')).toBe(
      'prod'
    );
  });

  // The YAML view is handed the resource instance, not a plain object shaped
  // like one: Headlamp's types promise its methods.
  it('hands the YAML view the workload instance with the reference cluster', () => {
    class Resource {
      _cluster = '';
      metadata = metadata;
      jsonData = { apiVersion: 'kubeflow.org/v1', kind: 'PyTorchJob', metadata };
      get cluster() {
        return this._cluster;
      }
      set cluster(value: string) {
        this._cluster = value;
      }
      getName() {
        return this.metadata.name;
      }
    }
    const instance = new Resource();

    render(
      <WorkloadHeader
        workload={instance}
        cluster="prod"
        definition={definition('cluster')}
        plural="pytorchjobs"
        phases={['Running']}
      />
    );

    const item = viewItems.slice(-1)[0];
    expect(item).toBeInstanceOf(Resource);
    expect(item.getName()).toBe('bert-training');
    expect(item.cluster).toBe('prod');
    // The object the view watches is left as it was.
    expect(instance.cluster).toBe('');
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

  // Headlamp's own pages show a back link above the section, and it follows the
  // browser history so the table keeps its filters. The drawer closes instead.
  it('has the back link on the page and not in the drawer', () => {
    const { container, unmount } = renderHeader();
    expect(container.querySelector('[data-back-link]')!.getAttribute('data-back-link')).toBe(
      'true'
    );
    unmount();

    const drawer = render(
      <WorkloadHeader
        workload={workload}
        cluster="prod"
        definition={definition('cluster')}
        plural="pytorchjobs"
        phases={['Running']}
        onClose={() => {}}
      />
    );

    expect(drawer.container.querySelector('[data-back-link]')!.getAttribute('data-back-link')).toBe(
      'false'
    );
  });

  // The meta-line links leave for another page, which the drawer would stay
  // open over.
  describe('in a drawer', () => {
    function renderInDrawer(onClose: () => void) {
      return render(
        <WorkloadHeader
          workload={workload}
          cluster="prod"
          definition={definition('cluster')}
          plural="pytorchjobs"
          phases={['Running']}
          onClose={onClose}
        />
      );
    }

    it('closes the drawer on a plain click of a link', async () => {
      const onClose = vi.fn();
      renderInDrawer(onClose);

      fireEvent.click(await screen.findByRole('link', { name: 'Native resource' }));

      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['ctrl', { ctrlKey: true }],
      ['cmd', { metaKey: true }],
      ['middle', { button: 1 }],
      ['shift', { shiftKey: true }],
      ['alt', { altKey: true }],
    ])('leaves the drawer open for a %s click that opens a new tab', async (_key, init) => {
      const onClose = vi.fn();
      renderInDrawer(onClose);

      fireEvent.click(await screen.findByRole('link', { name: 'Native resource' }), init);

      expect(onClose).not.toHaveBeenCalled();
    });

    it('closes the drawer on a plain click of the definition link and the map link', async () => {
      const onClose = vi.fn();
      render(
        <WorkloadHeader
          workload={workload}
          cluster="prod"
          definition={{
            ...definition('cluster'),
            rootKind: { group: 'apps', version: 'v1', kind: 'Deployment' },
          }}
          plural="deployments"
          phases={['Running']}
          onClose={onClose}
        />
      );

      fireEvent.click(screen.getByRole('link', { name: 'pytorchjob' }));
      fireEvent.click(screen.getByRole('link', { name: 'Show in Map' }));

      expect(onClose).toHaveBeenCalledTimes(2);
    });

    it('leaves the drawer open for a click that is not on a link', () => {
      const onClose = vi.fn();
      renderInDrawer(onClose);

      fireEvent.click(screen.getByLabelText('Workload details'));

      expect(onClose).not.toHaveBeenCalled();
    });
  });

  // Headlamp's customresource route needs a namespace segment, and a
  // cluster-scoped workload has none.
  it('links the native resource of a cluster-scoped workload with a "-" namespace', async () => {
    const clusterScoped = {
      metadata: { name: 'w1', uid: 'uid-9', creationTimestamp: '2026-08-01T00:00:00Z' },
      jsonData: { apiVersion: 'example.io/v1' },
      getAuthorization,
    };

    render(
      <WorkloadHeader
        workload={clusterScoped}
        cluster="prod"
        definition={{
          origin: 'catalog',
          rootKind: { group: 'example.io', version: 'v1', kind: 'Widget' },
          karta: { apiVersion: 'run.ai/v1alpha1', kind: 'Karta', metadata: { name: 'widget' } },
        }}
        plural="widgets"
        phases={[]}
      />
    );

    expect(
      (await screen.findByRole('link', { name: 'Native resource' })).getAttribute('href')
    ).toBe('/c/prod/customresource/widgets.example.io/-/w1');
  });

  it('describes the meta line as a group for assistive technology', () => {
    renderHeader();

    expect(screen.getByRole('group', { name: 'Workload details' })).toBeTruthy();
  });
});
