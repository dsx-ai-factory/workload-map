// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  getAllowedNamespaces,
  useKartaDefinitions,
  useKartaWasm,
  useServedKinds,
  useList,
  makeWorkloadClass,
  buildTree,
  mapProps,
  headerProps,
  routeParams,
  usePodAttribution,
} = vi.hoisted(() => ({
  getAllowedNamespaces: vi.fn(() => [] as string[]),
  useKartaDefinitions: vi.fn(),
  useKartaWasm: vi.fn(),
  useServedKinds: vi.fn(),
  useList: vi.fn(),
  makeWorkloadClass: vi.fn(),
  buildTree: vi.fn(),
  mapProps: [] as any[],
  headerProps: [] as any[],
  routeParams: { current: {} as Record<string, string> },
  usePodAttribution: vi.fn(),
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({ K8s: { cluster: { getAllowedNamespaces } } }));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  SectionBox: ({ children }: any) => <div>{children}</div>,
  Loader: ({ title }: any) => <div>{title}</div>,
  Link: ({ routeName, children }: any) => (
    <a href="/link" data-route={routeName}>
      {children}
    </a>
  ),
}));
vi.mock('../../hooks/useKartaDefinitions/useKartaDefinitions', () => ({ useKartaDefinitions }));
vi.mock('../../hooks/useKartaWasm/useKartaWasm', () => ({ useKartaWasm }));
vi.mock('../../hooks/useServedKinds/useServedKinds', () => ({
  useServedKinds,
  servedKindKey: (group: string, version: string, kind: string) => `${group}/${version}/${kind}`,
  groupVersionOf: (group: string, version: string) => (group ? `${group}/${version}` : version),
}));
vi.mock('../../hooks/usePodAttribution/usePodAttribution', () => ({ usePodAttribution }));
vi.mock('../../k8s/workloads', () => ({ makeWorkloadClass }));
vi.mock('../../lib/karta/kartaUtil', () => ({ buildTree }));
vi.mock('../workloadMap/WorkloadMap', () => ({
  WorkloadMap: (props: any) => {
    mapProps.push(props);
    return <div data-testid="map" />;
  },
}));
vi.mock('../workloadHeader/WorkloadHeader', () => ({
  WorkloadHeader: (props: any) => {
    headerProps.push(props);
    return (
      <div data-testid="header-box">
        <div data-testid="header">{props.phases?.join(',')}</div>
        {props.children}
      </div>
    );
  },
}));

vi.mock('../workloadVitals/WorkloadVitals', () => ({
  WorkloadVitals: (props: any) => (
    <div data-testid="vitals">
      {[
        props.creationTimestamp,
        props.phases.join(','),
        props.statusError ?? '',
        props.statusPending ? 'pending' : '',
      ].join('|')}
    </div>
  ),
}));

import { fromWorkloadRouteParams } from './workloadRoute';
import { REFRESH_INTERVAL_MS, WorkloadView } from './WorkloadView';

const definition = {
  origin: 'cluster',
  rootKind: { group: 'kubeflow.org', version: 'v1', kind: 'PyTorchJob' },
  karta: { apiVersion: 'run.ai/v1alpha1', kind: 'Karta', metadata: { name: 'pytorchjob' } },
};

function item(
  resourceVersion = '1',
  uid = 'uid-1',
  name = 'bert',
  namespace: string | undefined = 'ml'
) {
  const metadata = {
    name,
    namespace,
    uid,
    resourceVersion,
    creationTimestamp: '2026-01-01T00:55:00Z',
  };
  return { metadata, jsonData: { metadata } };
}

// What useList returns: the items and the error as a pair. While the first
// request is pending the items are null and isLoading is false, because
// Headlamp's list query has a placeholder.
function list(items: any[] | null, error: any = null) {
  return Object.assign([items, error], { isLoading: false });
}

beforeEach(() => {
  headerProps.length = 0;
  useKartaWasm.mockReset();
  useKartaWasm.mockReturnValue({ karta: null, error: null, loading: false });
  getAllowedNamespaces.mockReset();
  getAllowedNamespaces.mockReturnValue([]);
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
    statusPending: false,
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
  buildTree.mockResolvedValue({ Status: { Phases: ['Running'] }, Children: [] });
  mapProps.length = 0;
  usePodAttribution.mockReset();
  usePodAttribution.mockReturnValue({
    attribution: null,
    warnings: [],
    nodeNames: {},
    loading: false,
  });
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
      refetchInterval: REFRESH_INTERVAL_MS,
    });
    expect(makeWorkloadClass).toHaveBeenCalledWith(
      { group: 'kubeflow.org', version: 'v1', kind: 'PyTorchJob' },
      'pytorchjobs',
      true
    );
  });

  it('shows the vitals tiles in the header, with the workload creation time and status', async () => {
    render(<WorkloadView workload={routeRef()} />);

    const vitals = await screen.findByTestId('vitals');
    expect(vitals.textContent).toBe('2026-01-01T00:55:00Z|Running||');
  });

  it('puts the vitals tiles inside the header, above the workload map', async () => {
    render(<WorkloadView workload={routeRef()} />);

    const vitals = await screen.findByTestId('vitals');
    const map = await screen.findByTestId('map');
    expect(screen.getByTestId('header-box').contains(vitals)).toBe(true);
    expect(vitals.compareDocumentPosition(map) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('tells the vitals that the status is still being evaluated', async () => {
    buildTree.mockReturnValue(new Promise(() => {}));
    render(<WorkloadView workload={routeRef()} />);

    expect((await screen.findByTestId('vitals')).textContent).toBe(
      '2026-01-01T00:55:00Z|||pending'
    );
  });

  it('passes the evaluation error to the vitals, with no phases', async () => {
    buildTree.mockRejectedValue(new Error('wasm down'));
    render(<WorkloadView workload={routeRef()} />);

    await waitFor(() =>
      expect(screen.getByTestId('vitals').textContent).toBe('2026-01-01T00:55:00Z||wasm down|')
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
      statusPending: false,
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
      refetchInterval: REFRESH_INTERVAL_MS,
    });
  });

  // The real hook reports isLoading false while the first request is pending,
  // so the wait is read from the items, which stay null until the list arrives.
  it('shows a loader, not "not found", while the first list is pending', () => {
    useList.mockReturnValue(list(null));

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Loading workload')).toBeTruthy();
    expect(screen.queryByText('Workload not found')).toBeNull();
  });

  const engineFailed = () => ({
    karta: null,
    error: new Error('wasm load failed'),
    loading: false,
  });

  it('shows the engine error, not a missing definition, when the engine fails to load', () => {
    useKartaWasm.mockReturnValue(engineFailed());

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('The Karta engine failed to load')).toBeTruthy();
    expect(screen.getByText('wasm load failed')).toBeTruthy();
    expect(screen.queryByText('No Karta definition')).toBeNull();
    expect(screen.getByText('Back to workloads')).toBeTruthy();
  });

  // The failed engine also fails the catalog, so the definitions can still be
  // loading when the engine error is already known.
  it('shows the engine error ahead of the loader and a definitions error', () => {
    useKartaDefinitions.mockReturnValue({
      definitions: [],
      loading: true,
      statusPending: true,
      error: new Error('wasm load failed'),
    });
    useKartaWasm.mockReturnValue(engineFailed());

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('The Karta engine failed to load')).toBeTruthy();
    expect(screen.queryByText('Loading workload')).toBeNull();
  });

  it('closes the drawer from the engine error', () => {
    const onBack = vi.fn();
    useKartaWasm.mockReturnValue(engineFailed());

    render(<WorkloadView workload={routeRef()} onBack={onBack} />);
    fireEvent.click(screen.getByText('Back to workloads'));

    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('links back to the workloads page from the engine error when it is not a drawer', () => {
    useKartaWasm.mockReturnValue(engineFailed());

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Back to workloads').closest('a')?.dataset.route).toBe(
      'workload-map-workloads'
    );
  });

  // After the failed read there is no catalog, so the definitions report
  // loading again rather than a kind with no definition.
  it('shows the loader, not a missing definition, while the retried catalog loads', () => {
    const failedRead = {
      definitions: [],
      loading: false,
      statusPending: false,
      error: new Error('wasm load failed'),
    };
    useKartaDefinitions.mockImplementation((_cluster: string, attempt = 0) =>
      attempt === 0
        ? failedRead
        : { definitions: [], loading: true, statusPending: true, error: null }
    );
    useKartaWasm.mockImplementation((attempt = 0) =>
      attempt === 0 ? engineFailed() : { karta: {}, error: null, loading: false }
    );

    render(<WorkloadView workload={routeRef()} />);
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));

    expect(screen.getByText('Loading workload')).toBeTruthy();
    expect(screen.queryByText('No Karta definition')).toBeNull();
  });

  it('retries the engine, reads the definitions again and leaves the error', () => {
    useKartaWasm.mockImplementation((attempt = 0) =>
      attempt === 0 ? engineFailed() : { karta: {}, error: null, loading: false }
    );

    render(<WorkloadView workload={routeRef()} />);
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));

    expect(useKartaDefinitions).toHaveBeenLastCalledWith('prod', 1);
    expect(screen.queryByText('The Karta engine failed to load')).toBeNull();
  });

  it('reports a missing workload as not found', () => {
    useList.mockReturnValue(list([]));

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Workload not found')).toBeTruthy();
    expect(screen.queryByText('Access denied')).toBeNull();
  });

  // A list of a kind the cluster does not serve answers 404, which is a missing
  // workload to the user and not a failed read with no message.
  it('reports a 404 from the read as not found', () => {
    useList.mockReturnValue(list(null, { status: 404, message: 'nope' }));

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Workload not found')).toBeTruthy();
    expect(screen.queryByText('Unable to read workload')).toBeNull();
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

  it('keeps the header and warns that it is stale when a refresh fails', () => {
    useList.mockReturnValue(list([item()], { status: 503, message: 'unavailable' }));

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByTestId('header')).toBeTruthy();
    expect(screen.getByText('Could not refresh')).toBeTruthy();
    expect(screen.getByText(/unavailable/)).toBeTruthy();
  });

  it.each([401, 403])('drops the cached workload when a refresh is denied with %i', status => {
    useList.mockReturnValue(list([item()], { status, message: 'forbidden' }));

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Access denied')).toBeTruthy();
    expect(screen.queryByTestId('header')).toBeNull();
    expect(screen.queryByText('Could not refresh')).toBeNull();
  });

  it('shows no warning when the refresh succeeds', () => {
    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByTestId('header')).toBeTruthy();
    expect(screen.queryByText('Could not refresh')).toBeNull();
  });

  it('says so when no definition describes the kind', () => {
    useKartaDefinitions.mockReturnValue({
      definitions: [],
      loading: false,
      error: null,
      statusPending: false,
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
      statusPending: true,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Loading workload')).toBeTruthy();
    expect(screen.queryByText('No Karta definition')).toBeNull();
  });

  it('stops waiting when the cluster definitions fail to load', () => {
    useKartaDefinitions.mockReturnValue({
      definitions: [],
      loading: false,
      error: new Error('forbidden'),
      statusPending: false,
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
      statusPending: true,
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
    buildTree.mockRejectedValue(new Error('wasm down'));

    render(<WorkloadView workload={routeRef()} />);

    await waitFor(() => expect(headerProps.slice(-1)[0].statusError).toBe('wasm down'));
  });

  it('shows the structure of the workload under the header', async () => {
    render(<WorkloadView workload={routeRef()} />);

    await waitFor(() =>
      expect(mapProps.slice(-1)[0].tree).toEqual({ Status: { Phases: ['Running'] }, Children: [] })
    );
    expect(mapProps.slice(-1)[0].root).toMatchObject({
      name: 'bert',
      kind: 'PyTorchJob',
      phases: ['Running'],
    });
    expect(screen.getByTestId('map')).toBeTruthy();
  });

  it('passes no phases to the header while the tree builds', async () => {
    buildTree.mockReturnValue(new Promise(() => {}));

    render(<WorkloadView workload={routeRef()} />);

    await waitFor(() => expect(headerProps.length).toBeGreaterThan(0));
    expect(headerProps.slice(-1)[0].phases).toBeUndefined();
  });

  it('shows no phases for a tree that came back without a status', async () => {
    buildTree.mockResolvedValue({ Status: null, Children: [] });

    render(<WorkloadView workload={routeRef()} />);

    await waitFor(() => expect(mapProps.slice(-1)[0].tree).not.toBeNull());
    expect(headerProps.slice(-1)[0].phases).toEqual([]);
  });

  it('reports a tree that could not be built without hiding the header', async () => {
    buildTree.mockRejectedValue(new Error('tree down'));

    render(<WorkloadView workload={routeRef()} />);

    await waitFor(() => expect(mapProps.slice(-1)[0].treeError).toBe('tree down'));
    expect(screen.getByTestId('header')).toBeTruthy();
  });

  it('does not show the structure of a workload that is not there', () => {
    useList.mockReturnValue(list([]));

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.queryByTestId('map')).toBeNull();
  });

  // The status in the header is read off the tree of the map, so one build serves both.
  it('builds the tree once for a version of the workload, and again for a new one', async () => {
    const { rerender } = render(<WorkloadView workload={routeRef()} />);
    await waitFor(() => expect(buildTree).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(headerProps.slice(-1)[0].phases).toEqual(['Running']));

    rerender(<WorkloadView workload={routeRef()} />);
    expect(buildTree).toHaveBeenCalledTimes(1);

    useList.mockReturnValue(list([item('2')]));
    rerender(<WorkloadView workload={routeRef()} />);
    await waitFor(() => expect(buildTree).toHaveBeenCalledTimes(2));
  });

  // The route params are decoded before they reach the API path, so a value
  // like "..%2F..%2Fapi" arrives as "../../api".
  it.each([
    ['name', { name: '../../api', namespace: 'ml' }],
    ['name', { name: 'a%2Fb', namespace: 'ml' }],
    ['name', { name: '..', namespace: 'ml' }],
    ['name', { name: 'a?x=1', namespace: 'ml' }],
    ['name', { name: 'a#b', namespace: 'ml' }],
    ['name', { name: 'a\\b', namespace: 'ml' }],
    ['name', { name: 'a,metadata.namespace=x', namespace: 'ml' }],
    ['name', { name: 'a!b', namespace: 'ml' }],
    ['namespace', { name: 'bert', namespace: 'a,b' }],
    ['namespace', { name: 'bert', namespace: 'a/b' }],
    ['namespace', { name: 'bert', namespace: 'a?b' }],
  ])('refuses a %s that can change the request', (_field, parts) => {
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

  // Headlamp drops a disallowed namespace from the request, which then lists
  // every namespace: the view must not ask, and must say why.
  it('does not read a workload whose namespace the cluster does not allow', () => {
    getAllowedNamespaces.mockReturnValue(['dev']);

    render(<WorkloadView workload={routeRef()} />);

    expect(getAllowedNamespaces).toHaveBeenCalledWith('prod');
    expect(screen.getByText('Namespace not allowed')).toBeTruthy();
    expect(screen.getByText(/Namespace ml is not in the allowed namespaces/)).toBeTruthy();
    expect(screen.queryByText('Workload not found')).toBeNull();
    expect(useList).not.toHaveBeenCalled();
  });

  it('reads the workload when its namespace is allowed', () => {
    getAllowedNamespaces.mockReturnValue(['dev', 'ml']);

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByTestId('header')).toBeTruthy();
  });

  // A cluster-scoped kind has no namespace to allow or deny.
  it('ignores the allowed namespaces for a cluster-scoped kind', () => {
    getAllowedNamespaces.mockReturnValue(['dev']);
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
      statusPending: false,
    });
    useServedKinds.mockReturnValue({
      served: new Map([['/v1/Node', { plural: 'nodes', namespaced: false }]]),
      failedGroupVersions: new Set(),
      loading: false,
      error: null,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByTestId('header')).toBeTruthy();
    expect(screen.queryByText('Namespace not allowed')).toBeNull();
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
    const tfJob = {
      ...definition,
      rootKind: { group: 'kubeflow.org', version: 'v1', kind: 'TFJob' },
    };
    useKartaDefinitions.mockReturnValue({
      definitions: [definition, tfJob],
      loading: false,
      error: null,
      statusPending: false,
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

    buildTree.mockReturnValue(new Promise(() => {}));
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

    buildTree.mockReturnValue(new Promise(() => {}));
    rerender(<WorkloadView workload={ref('b')} />);

    expect(screen.getByTestId('header').textContent).toBe('');
  });

  describe('while the definitions and discovery resolve', () => {
    it('shows a loader while the catalog is being read', () => {
      useKartaDefinitions.mockReturnValue({
        definitions: [],
        loading: true,
        error: null,
        statusPending: true,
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

      const link = screen.getByRole('link', { name: 'Back to workloads' });

      expect(link.getAttribute('data-route')).toBe('workload-map-workloads');
      expect(screen.queryByRole('button', { name: 'Back to workloads' })).toBeNull();
    });

    // Each view builds its own way back: one that forgot onBack would navigate
    // away from the drawer's table.
    it.each([
      [
        'no definition',
        () =>
          useKartaDefinitions.mockReturnValue({
            definitions: [],
            loading: false,
            error: null,
            statusPending: false,
          }),
      ],
      [
        'kind not served',
        () =>
          useServedKinds.mockReturnValue({
            served: new Map(),
            failedGroupVersions: new Set(),
            loading: false,
            error: null,
          }),
      ],
      ['workload not found', () => useList.mockReturnValue(list([]))],
      ['access denied', () => useList.mockReturnValue(list(null, { status: 403, message: 'no' }))],
      ['namespace not allowed', () => getAllowedNamespaces.mockReturnValue(['dev'])],
    ])('closes the drawer from the %s view', (_view, arrange) => {
      arrange();
      const onBack = vi.fn();

      render(<WorkloadView workload={routeRef()} onBack={onBack} />);
      fireEvent.click(screen.getByRole('button', { name: 'Back to workloads' }));

      expect(onBack).toHaveBeenCalledTimes(1);
    });

    it('closes the drawer from the invalid reference view', () => {
      const onBack = vi.fn();

      render(<WorkloadView workload={{ ...routeRef(), name: 'a?b' }} onBack={onBack} />);
      fireEvent.click(screen.getByRole('button', { name: 'Back to workloads' }));

      expect(onBack).toHaveBeenCalledTimes(1);
    });

    it('is offered when no definition describes the kind', () => {
      useKartaDefinitions.mockReturnValue({
        definitions: [],
        loading: false,
        error: null,
        statusPending: false,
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
      statusPending: false,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText(/Definitions could not be read: catalog unreadable/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to workloads' })).toBeTruthy();
  });
});

describe('WorkloadView pods toggle', () => {
  const lastMap = () => mapProps[mapProps.length - 1];
  const lastRead = () => usePodAttribution.mock.calls[usePodAttribution.mock.calls.length - 1][0];

  it('reads no pods until the toggle is turned on', async () => {
    render(<WorkloadView workload={routeRef()} />);
    await screen.findByTestId('map');

    expect(lastMap().showPods).toBe(false);
    expect(lastRead()).toMatchObject({ enabled: false, cluster: 'prod', namespace: 'ml' });

    act(() => lastMap().onShowPodsChange(true));

    expect(lastMap().showPods).toBe(true);
    expect(lastRead()).toMatchObject({ enabled: true, intervalMs: REFRESH_INTERVAL_MS });
    expect(lastRead().workload).toMatchObject({ metadata: { name: 'bert' } });
    expect(lastRead().tree).toBeTruthy();
    expect(lastRead().definition).toBeTruthy();
    expect(lastMap().pods).toBe(usePodAttribution.mock.results.at(-1)!.value);
  });

  it('offers no toggle for a workload that is not namespaced, and reads no namespace', async () => {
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
      statusPending: false,
    });
    useServedKinds.mockReturnValue({
      served: new Map([['/v1/Node', { plural: 'nodes', namespaced: false }]]),
      failedGroupVersions: new Set(),
      loading: false,
      error: null,
    });

    render(<WorkloadView workload={routeRef()} />);
    await screen.findByTestId('map');

    expect(lastMap().onShowPodsChange).toBeUndefined();
    expect(lastRead().namespace).toBeUndefined();
  });
});

describe('WorkloadView load timings', () => {
  const ready = (key: string) =>
    screen.getByTestId(`load-stage-${key}`).getAttribute('data-ready') === 'true';

  it('lists what the page waits on, and what is ready, while it loads', () => {
    useKartaDefinitions.mockReturnValue({
      definitions: [],
      loading: true,
      error: null,
      statusPending: false,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(screen.getByText('Loading workload')).toBeTruthy();
    expect(ready('engine')).toBe(true);
    expect(ready('definitions')).toBe(false);
    expect(ready('discovery')).toBe(false);
    expect(ready('workload')).toBe(false);
    expect(ready('tree')).toBe(false);
  });

  it('shows the engine as the stage still waiting while it downloads', () => {
    useKartaWasm.mockReturnValue({ karta: null, error: null, loading: true });
    useKartaDefinitions.mockReturnValue({
      definitions: [],
      loading: true,
      error: null,
      statusPending: false,
    });

    render(<WorkloadView workload={routeRef()} />);

    expect(ready('engine')).toBe(false);
  });

  it('shows the workload as the stage still waiting once the page has the rest', () => {
    useList.mockReturnValue(list(null));

    render(<WorkloadView workload={routeRef()} />);

    expect(ready('engine')).toBe(true);
    expect(ready('definitions')).toBe(true);
    expect(ready('discovery')).toBe(true);
    expect(ready('workload')).toBe(false);
  });

  it('says when each stage was ready once the workload is shown', async () => {
    render(<WorkloadView workload={routeRef()} />);

    const line = await screen.findByTestId('load-timings');
    await vi.waitFor(() => expect(line.textContent).toContain('Structure'));
    for (const label of ['Engine', 'Definitions', 'Cluster discovery', 'Workload', 'Structure']) {
      expect(line.textContent).toContain(label);
    }
    expect(line.textContent).toMatch(/^Loaded in \d+\.\d{2} s\./);
  });
});
