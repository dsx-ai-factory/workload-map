// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  useKartaDefinitions,
  useServedKinds,
  useList,
  makeWorkloadClass,
  evaluatePhases,
  headerProps,
  routeParams,
} = vi.hoisted(() => ({
  useKartaDefinitions: vi.fn(),
  useServedKinds: vi.fn(),
  useList: vi.fn(),
  makeWorkloadClass: vi.fn(),
  evaluatePhases: vi.fn(),
  headerProps: [] as any[],
  routeParams: { current: {} as Record<string, string> },
}));

vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  SectionBox: ({ children }: any) => <div>{children}</div>,
  Loader: ({ title }: any) => <div>{title}</div>,
  Link: ({ children }: any) => <a href="/link">{children}</a>,
}));
vi.mock('../../hooks/useKartaDefinitions/useKartaDefinitions', () => ({ useKartaDefinitions }));
vi.mock('../../hooks/useServedKinds/useServedKinds', () => ({
  useServedKinds,
  servedKindKey: (group: string, version: string, kind: string) => `${group}/${version}/${kind}`,
  groupVersionOf: (group: string, version: string) => (group ? `${group}/${version}` : version),
}));
vi.mock('../../lib/karta/workloads', () => ({ makeWorkloadClass }));
vi.mock('../../lib/karta/kartaUtil', () => ({ evaluatePhases }));
vi.mock('../workloadHeader/WorkloadHeader', () => ({
  WorkloadHeader: (props: any) => {
    headerProps.push(props);
    return <div data-testid="header">{props.phases.join(',')}</div>;
  },
}));

import { fromWorkloadRouteParams } from './workloadRoute';
import { WorkloadView } from './WorkloadView';

const definition = {
  origin: 'cluster',
  rootKind: { group: 'kubeflow.org', version: 'v1', kind: 'PyTorchJob' },
  karta: { apiVersion: 'run.ai/v1alpha1', kind: 'Karta', metadata: { name: 'pytorchjob' } },
};

function item(resourceVersion = '1', uid = 'uid-1', name = 'bert', namespace: string | undefined = 'ml') {
  const metadata = { name, namespace, uid, resourceVersion };
  return { metadata, jsonData: { metadata } };
}

// What useList returns: the items and the error as a pair, and the loading
// flag beside them.
function list(items: any[] | null, error: any = null, isLoading = false) {
  return Object.assign([items, error], { isLoading });
}

beforeEach(() => {
  headerProps.length = 0;
  routeParams.current = {
    clusterName: 'prod',
    group: 'kubeflow.org',
    version: 'v1',
    kind: 'PyTorchJob',
    namespace: 'ml',
    name: 'bert',
  };
  makeWorkloadClass.mockReset();
  makeWorkloadClass.mockReturnValue({ useList });
  useKartaDefinitions.mockReturnValue({
    definitions: [definition],
    loading: false,
    error: null,
    clusterLoading: false,
  });
  useServedKinds.mockReturnValue({
    served: new Map([['kubeflow.org/v1/PyTorchJob', { plural: 'pytorchjobs', namespaced: true }]]),
    failedGroupVersions: new Set(),
    loading: false,
    error: null,
  });
  // The workload the view asks for, as the list would return it.
  useList.mockImplementation(({ namespace, fieldSelector }: any) =>
    list([item('1', 'uid-1', fieldSelector.replace('metadata.name=', ''), namespace)])
  );
  evaluatePhases.mockResolvedValue(['Running']);
});

// What the page hands the view: the reference decoded from the address.
function routeRef() {
  return fromWorkloadRouteParams(routeParams.current);
}

describe('WorkloadView', () => {
  it('shows the header with the evaluated status', async () => {
    render(<WorkloadView workload={routeRef()} />);

    expect((await screen.findByTestId('header')).textContent).toBe('Running');
    expect(useList).toHaveBeenCalledWith({
      cluster: 'prod',
      namespace: 'ml',
      fieldSelector: 'metadata.name=bert',
    });
    expect(makeWorkloadClass).toHaveBeenCalledWith(
      { group: 'kubeflow.org', version: 'v1', kind: 'PyTorchJob' },
      'pytorchjobs',
      true
    );
  });

  // A core kind has no group and a cluster-scoped one has no namespace, and
  // both travel as "_" in the address. Asking for the namespace "_" would be a
  // false "not found".
  it('reads a cluster-scoped core workload without a group or namespace', async () => {
    routeParams.current = {
      clusterName: 'prod',
      group: '_',
      version: 'v1',
      kind: 'Node',
      namespace: '_',
      name: 'node-1',
    };
    useKartaDefinitions.mockReturnValue({
      definitions: [{ ...definition, rootKind: { group: '', version: 'v1', kind: 'Node' } }],
      loading: false,
      error: null,
      clusterLoading: false,
    });
    useServedKinds.mockReturnValue({
      served: new Map([['/v1/Node', { plural: 'nodes', namespaced: false }]]),
      failedGroupVersions: new Set(),
      loading: false,
      error: null,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(await screen.findByTestId('header')).toBeTruthy();
    expect(makeWorkloadClass).toHaveBeenCalledWith(
      { group: '', version: 'v1', kind: 'Node' },
      'nodes',
      false
    );
    expect(useList).toHaveBeenCalledWith({
      cluster: 'prod',
      namespace: undefined,
      fieldSelector: 'metadata.name=node-1',
    });
  });

  it('shows a loader while the workload is being read', () => {
    useList.mockReturnValue(list(null, null, true));

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Loading workload')).toBeTruthy();
  });

  it('reports a missing workload as not found', () => {
    useList.mockReturnValue(list([]));

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Workload not found')).toBeTruthy();
    expect(screen.queryByText('Access denied')).toBeNull();
  });

  it.each([401, 403])('reports a %i as access denied, apart from not found', status => {
    useList.mockReturnValue(list(null, { status, message: 'forbidden' }));

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Access denied')).toBeTruthy();
    expect(screen.queryByText('Workload not found')).toBeNull();
  });

  it('reports any other failure with its message', () => {
    useList.mockReturnValue(list(null, { status: 500, message: 'boom' }));

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Unable to read workload')).toBeTruthy();
    expect(screen.getByText(/boom/)).toBeTruthy();
  });

  it('keeps the header when a refresh fails after the workload was read', () => {
    useList.mockReturnValue(list([item()], { status: 500, message: 'boom' }));

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByTestId('header')).toBeTruthy();
  });

  it('says so when no definition describes the kind', () => {
    useKartaDefinitions.mockReturnValue({
      definitions: [],
      loading: false,
      error: null,
      clusterLoading: false,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('No Karta definition')).toBeTruthy();
  });

  // The hook reports loading once the catalog is read. A definition that lives
  // only on the cluster would otherwise show as missing until the CRs arrive.
  it('waits for the cluster definitions before concluding there is none', () => {
    useKartaDefinitions.mockReturnValue({
      definitions: [],
      loading: false,
      error: null,
      clusterLoading: true,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Loading workload')).toBeTruthy();
    expect(screen.queryByText('No Karta definition')).toBeNull();
  });

  it('stops waiting when the Karta CRD is not installed', () => {
    useKartaDefinitions.mockReturnValue({
      definitions: [],
      loading: false,
      error: null,
      clusterLoading: false,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('No Karta definition')).toBeTruthy();
  });

  it('stops waiting when the cluster definitions fail to load', () => {
    useKartaDefinitions.mockReturnValue({
      definitions: [],
      loading: false,
      error: new Error('forbidden'),
      clusterLoading: false,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText(/Definitions could not be read: forbidden/)).toBeTruthy();
  });

  // A failed catalog sets the error too. It must not end the wait while the
  // cluster read is still pending, or a cluster-only definition would show as
  // missing.
  it('keeps waiting for the cluster definitions when the catalog failed', () => {
    useKartaDefinitions.mockReturnValue({
      definitions: [],
      loading: false,
      error: new Error('catalog unreadable'),
      clusterLoading: true,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Loading workload')).toBeTruthy();
    expect(screen.queryByText(/Definitions could not be read/)).toBeNull();
  });

  it('says so when the cluster does not serve the kind', () => {
    useServedKinds.mockReturnValue({
      served: new Map(),
      failedGroupVersions: new Set(),
      loading: false,
      error: null,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Kind not served')).toBeTruthy();
  });

  // The group is listed but its resource list did not answer: that is a
  // failure to retry, not a kind the cluster lacks.
  it('reports a group that did not answer as a discovery failure', () => {
    useServedKinds.mockReturnValue({
      served: new Map(),
      failedGroupVersions: new Set(['kubeflow.org/v1']),
      loading: false,
      error: null,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Discovery failed')).toBeTruthy();
    expect(screen.getByText(/discovery failed for kubeflow.org\/v1/)).toBeTruthy();
    expect(screen.queryByText('Kind not served')).toBeNull();
  });

  it('reports a discovery error with its message', () => {
    useServedKinds.mockReturnValue({
      served: null,
      failedGroupVersions: new Set(),
      loading: false,
      error: new Error('nope'),
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText(/Discovery failed on cluster prod: nope/)).toBeTruthy();
  });

  it('shows the status as unavailable when the engine fails', async () => {
    evaluatePhases.mockRejectedValue(new Error('wasm down'));

    render(<WorkloadView workload={routeRef()} />);

    await waitFor(() => expect(headerProps.slice(-1)[0].statusError).toBe('wasm down'));
  });

  it('evaluates again only for a new version of the workload', async () => {
    const { rerender } = render(<WorkloadView workload={routeRef()} />);
    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(1));

    rerender(<WorkloadView workload={routeRef()} />);
    expect(evaluatePhases).toHaveBeenCalledTimes(1);

    useList.mockReturnValue(list([item('2')]));
    rerender(<WorkloadView workload={routeRef()} />);
    await waitFor(() => expect(evaluatePhases).toHaveBeenCalledTimes(2));
  });

  // The route params are decoded before they reach the API path, so a value
  // like "..%2F..%2Fapi" arrives as "../../api".
  it.each([
    ['name', { name: '../../api', namespace: 'ml' }],
    ['name', { name: 'a%2Fb', namespace: 'ml' }],
    ['name', { name: '..', namespace: 'ml' }],
    ['namespace', { name: 'bert', namespace: 'a/b' }],
  ])('refuses a %s that can change the request path', (_field, parts) => {
    render(
      <WorkloadView
        workload={{
          cluster: 'prod',
          group: 'kubeflow.org',
          version: 'v1',
          kind: 'PyTorchJob',
          ...parts,
        }}
      />
    );

    expect(screen.getByText('Invalid workload reference')).toBeTruthy();
    expect(useList).not.toHaveBeenCalled();
  });

  // The list is read for one name, but a namespace the cluster disallows is
  // dropped from the request, which then lists every namespace.
  it('ignores a workload of the same name in another namespace', () => {
    const other = item('1', 'uid-2');
    other.metadata.namespace = 'other';
    useList.mockReturnValue(list([other]));

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Workload not found')).toBeTruthy();
    expect(screen.queryByTestId('header')).toBeNull();
  });

  // The list drops a deleted object and adds a re-created one, which the
  // single-object watch did not: it kept the deleted one.
  it('shows not found while a deleted workload is gone, then the re-created one', () => {
    const { rerender } = render(<WorkloadView workload={routeRef()} />);
    expect(screen.getByTestId('header')).toBeTruthy();

    useList.mockReturnValue(list([]));
    rerender(<WorkloadView workload={routeRef()} />);
    expect(screen.getByText('Workload not found')).toBeTruthy();

    useList.mockReturnValue(list([item('5', 'uid-2')]));
    rerender(<WorkloadView workload={routeRef()} />);
    expect(headerProps.slice(-1)[0].workload.metadata.uid).toBe('uid-2');
  });

  // A namespace and a name can repeat across kinds, so the kind is part of the
  // identity too.
  it('does not carry one workload status over to another kind of the same name', async () => {
    const tfJob = { ...definition, rootKind: { group: 'kubeflow.org', version: 'v1', kind: 'TFJob' } };
    useKartaDefinitions.mockReturnValue({
      definitions: [definition, tfJob],
      loading: false,
      error: null,
      clusterLoading: false,
    });
    useServedKinds.mockReturnValue({
      served: new Map([
        ['kubeflow.org/v1/PyTorchJob', { plural: 'pytorchjobs', namespaced: true }],
        ['kubeflow.org/v1/TFJob', { plural: 'tfjobs', namespaced: true }],
      ]),
      failedGroupVersions: new Set(),
      loading: false,
      error: null,
    });
    const ref = (kind: string) => ({
      cluster: 'prod',
      group: 'kubeflow.org',
      version: 'v1',
      kind,
      namespace: 'ml',
      name: 'bert',
    });
    const { rerender } = render(<WorkloadView workload={ref('PyTorchJob')} />);
    await waitFor(() => expect(screen.getByTestId('header').textContent).toBe('Running'));

    evaluatePhases.mockReturnValue(new Promise(() => {}));
    rerender(<WorkloadView workload={ref('TFJob')} />);

    expect(screen.getByTestId('header').textContent).toBe('');
  });

  // Both workloads report the same resourceVersion, which is per cluster and
  // can repeat, so only the identity tells them apart.
  it('does not carry one workload status over to the next', async () => {
    const ref = (name: string) => ({
      cluster: 'prod',
      group: 'kubeflow.org',
      version: 'v1',
      kind: 'PyTorchJob',
      namespace: 'ml',
      name,
    });
    const { rerender } = render(<WorkloadView workload={ref('a')} />);
    await waitFor(() => expect(screen.getByTestId('header').textContent).toBe('Running'));

    evaluatePhases.mockReturnValue(new Promise(() => {}));
    rerender(<WorkloadView workload={ref('b')} />);

    expect(screen.getByTestId('header').textContent).toBe('');
  });

  describe('while the definitions and discovery resolve', () => {
    it('shows a loader while the catalog is being read', () => {
      useKartaDefinitions.mockReturnValue({
        definitions: [],
        loading: true,
        error: null,
        clusterLoading: true,
      });

      render(<WorkloadView workload={routeRef()} />);

      expect(screen.getByText('Loading workload')).toBeTruthy();
      expect(screen.queryByText('No Karta definition')).toBeNull();
    });

    it('shows a loader while discovery is running', () => {
      useServedKinds.mockReturnValue({
        served: null,
        failedGroupVersions: new Set(),
        loading: true,
        error: null,
      });

      render(<WorkloadView workload={routeRef()} />);

      expect(screen.getByText('Loading workload')).toBeTruthy();
      expect(screen.queryByText('Kind not served')).toBeNull();
    });

    // Discovery has not answered yet, which is not the same as having answered
    // without the kind.
    it('shows a loader while discovery has not answered, without an error', () => {
      useServedKinds.mockReturnValue({
        served: null,
        failedGroupVersions: new Set(),
        loading: false,
        error: null,
      });

      render(<WorkloadView workload={routeRef()} />);

      expect(screen.getByText('Loading workload')).toBeTruthy();
    });
  });

  describe('the way back', () => {
    // Navigating from the drawer would clear the table's filters and leave the
    // drawer open over it, so there it closes the drawer instead.
    it('closes the drawer instead of navigating when it is shown in one', () => {
      useList.mockReturnValue(list([]));
      const onBack = vi.fn();

      render(<WorkloadView workload={routeRef()} onBack={onBack} />);
      fireEvent.click(screen.getByRole('button', { name: 'Back to workloads' }));

      expect(onBack).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('link', { name: 'Back to workloads' })).toBeNull();
    });

    it('is a link to the workloads page when it is shown as a page', () => {
      useList.mockReturnValue(list([]));

      render(<WorkloadView workload={routeRef()} />);

      expect(screen.getByRole('link', { name: 'Back to workloads' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Back to workloads' })).toBeNull();
    });

    it('is offered when no definition describes the kind', () => {
      useKartaDefinitions.mockReturnValue({
        definitions: [],
        loading: false,
        error: null,
        clusterLoading: false,
      });

      render(<WorkloadView workload={routeRef()} />);

      expect(screen.getByRole('link', { name: 'Back to workloads' })).toBeTruthy();
    });

    it('is offered when the cluster does not serve the kind', () => {
      useServedKinds.mockReturnValue({
        served: new Map(),
        failedGroupVersions: new Set(),
        loading: false,
        error: null,
      });

      render(<WorkloadView workload={routeRef()} />);

      expect(screen.getByRole('link', { name: 'Back to workloads' })).toBeTruthy();
    });

    it('is offered when the workload cannot be read', () => {
      useList.mockReturnValue(list([]));

      render(<WorkloadView workload={routeRef()} />);

      expect(screen.getByRole('link', { name: 'Back to workloads' })).toBeTruthy();
    });
  });

  it('names the definitions error and keeps the way back', () => {
    useKartaDefinitions.mockReturnValue({
      definitions: [],
      loading: false,
      error: new Error('catalog unreadable'),
      clusterLoading: false,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText(/Definitions could not be read: catalog unreadable/)).toBeTruthy();
  });
});
