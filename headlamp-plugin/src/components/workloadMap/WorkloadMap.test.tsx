// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { createTheme, hexToRgb, ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { flowProps, flowApi } = vi.hoisted(() => ({
  flowProps: [] as any[],
  flowApi: {
    getNodes: vi.fn(() => [] as any[]),
    getViewport: vi.fn(() => ({ x: 0, y: 0, zoom: 1 })),
    fitView: vi.fn(),
    setViewport: vi.fn(),
  },
}));

vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  SectionBox: ({ title, headerProps, children }: any) => (
    <section aria-label={title}>
      <h2>{title}</h2>
      {headerProps?.actions}
      {children}
    </section>
  ),
  Loader: ({ title }: any) => <div>{title}</div>,
  StatusLabel: ({ status, children }: any) => <span data-status={status}>{children}</span>,
}));
vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('@xyflow/react/dist/style.css', () => ({}));
// jsdom has no layout, so the renderer cannot size or place anything. The
// stand-in draws each node through the node type it was given.
vi.mock('@xyflow/react', () => ({
  Position: { Top: 'top', Bottom: 'bottom' },
  Handle: () => null,
  Background: () => <div data-testid="grid" />,
  Controls: ({ showInteractive, position }: any) => (
    <div
      data-testid="controls"
      data-interactive={String(showInteractive)}
      data-position={position}
    />
  ),
  useReactFlow: () => flowApi,
  useStore: (select: any) => select({ width: 600, height: 400 }),
  Panel: ({ children }: any) => <div data-testid="panel">{children}</div>,
  ReactFlow: (props: any) => {
    flowProps.push(props);
    const Node = props.nodeTypes.workloadMap;
    return (
      <div data-testid="flow" data-color-mode={props.colorMode}>
        {props.nodes.map((node: any) => (
          <Node key={node.id} id={node.id} data={node.data} />
        ))}
        {props.children}
      </div>
    );
  },
}));

import type { WorkloadTree } from '../../lib/karta/karta.types';
import { accentColor } from './MapNode';
import { WorkloadMap } from './WorkloadMap';

const root = {
  name: 'bert',
  kind: 'PyTorchJob',
  namespace: 'team-nlp',
  phases: ['Running', 'Degraded'],
};

const tree: WorkloadTree = {
  Status: { Phases: ['Running'] },
  Children: [
    {
      Name: 'worker',
      Kind: { group: '', version: 'v1', kind: 'Pod' },
      HasPodDefinition: true,
      Instances: [
        {
          InstanceKey: null,
          ReplicaKey: null,
          Scale: { replicas: 3, minReplicas: 2, maxReplicas: 9 },
          ExtractedInstance: null,
          Children: [],
        },
      ],
    },
  ],
};

beforeEach(() => {
  flowProps.length = 0;
  flowApi.fitView.mockClear();
  flowApi.getNodes.mockReturnValue([]);
});

describe('WorkloadMap', () => {
  it('shows a loader until the tree is there', () => {
    render(<WorkloadMap tree={null} root={root} />);

    expect(screen.getByText('Loading structure')).toBeTruthy();
    expect(screen.queryByTestId('flow')).toBeNull();
  });

  it('says why the tree is missing when it could not be built', () => {
    render(<WorkloadMap tree={null} treeError="engine failed" root={root} />);

    expect(screen.getByText(/could not be built: engine failed/)).toBeTruthy();
    expect(screen.queryByText('Loading structure')).toBeNull();
  });

  it('draws the root and the components of the tree', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    expect(screen.getByRole('heading', { name: 'Workload Tree' })).toBeTruthy();
    expect(screen.getByTestId('map-node-root').textContent).toContain('PyTorchJob · bert');
    expect(screen.getByTestId('map-node-root').textContent).toContain('team-nlp');
    expect(screen.getByTestId('map-node-component').textContent).toContain('worker');
  });

  it('shows the values of a component: kind, count and scale bounds', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    const card = screen.getByTestId('map-node-component').textContent;
    expect(card).toContain('Pod · v1 · scale 2..9');
    expect(card).toContain('x3');
  });

  it('keeps the detail row of a card that has nothing to show', () => {
    const logical: WorkloadTree = {
      Status: null,
      Children: [
        {
          Name: 'group',
          Kind: null,
          HasPodDefinition: false,
          Instances: [
            {
              InstanceKey: null,
              ReplicaKey: null,
              Scale: null,
              ExtractedInstance: null,
              Children: [],
            },
          ],
        },
      ],
    };

    render(<WorkloadMap tree={logical} root={{ ...root, namespace: undefined }} />);

    const rows = screen.getAllByTestId('map-node-detail');
    expect(rows).toHaveLength(2);
    expect(rows.map(row => row.textContent?.trim())).toEqual(['', '']);
  });

  it('draws the grid and the zoom controls, without the lock button', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    expect(screen.getByTestId('grid')).toBeTruthy();
    expect(screen.getByTestId('controls').getAttribute('data-interactive')).toBe('false');
  });

  // The wrapper of a node takes the focus, so it carries the name read out.
  it('names every node for a screen reader, and describes the map as read-only', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    const props = flowProps.slice(-1)[0];
    expect(props.nodes[0].ariaLabel).toBe('root, PyTorchJob · bert, team-nlp');
    expect(props.nodes[1].ariaLabel).toContain('component, worker, x3, Pod · v1 · scale 2..9');
    expect(props.ariaLabelConfig['node.a11yDescription.default']).toMatch(/Read-only/);
  });

  it('colours each legend swatch like the cards of its kind', () => {
    render(<WorkloadMap tree={tree} root={root} />);
    const theme = createTheme();

    (['root', 'component', 'instance'] as const).forEach(kind => {
      expect(getComputedStyle(screen.getByTestId(`legend-swatch-${kind}`)).backgroundColor).toBe(
        hexToRgb(accentColor(theme, kind))
      );
    });
  });

  it('explains the colours', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    expect(
      Array.from(screen.getByTestId('map-legend').children).map(entry => entry.textContent)
    ).toEqual(['workload', 'component', 'instance']);
  });

  it('shows each phase of the root as a phase chip', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    expect(screen.getByText('Running').closest('[data-phase="Running"]')).not.toBeNull();
    expect(screen.getByText('Degraded').closest('[data-phase="Degraded"]')).not.toBeNull();
  });

  it('shows the status of the root as unavailable when it could not be evaluated', () => {
    render(<WorkloadMap tree={tree} root={{ ...root, phases: [], statusError: 'wasm down' }} />);

    expect(screen.getByText('Unavailable').getAttribute('data-status')).toBe('error');
  });

  it('places every node and links the edges', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    const { nodes, edges } = flowProps.slice(-1)[0];
    expect(nodes).toHaveLength(2);
    expect(nodes.every((node: any) => Number.isFinite(node.position.x))).toBe(true);
    expect(nodes[1].position.y).toBeGreaterThan(nodes[0].position.y);
    expect(edges).toEqual([expect.objectContaining({ source: nodes[0].id, target: nodes[1].id })]);
  });

  it('is read-only', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    expect(flowProps.slice(-1)[0].onlyRenderVisibleElements).toBeUndefined();
    expect(flowProps.slice(-1)[0]).toMatchObject({
      nodesDraggable: false,
      nodesConnectable: false,
      elementsSelectable: false,
    });
  });

  // The map sits in a scrolling page: the wheel must scroll the page.
  it('leaves the wheel to the page and renders every card, so Tab reaches all', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    expect(flowProps.slice(-1)[0]).toMatchObject({
      zoomOnScroll: false,
      zoomActivationKeyCode: ['Meta', 'Control'],
      preventScrolling: false,
      panOnDrag: true,
    });
  });

  describe('refitting the view', () => {
    const tree: WorkloadTree = {
      Status: null,
      Children: [{ Name: 'worker', Kind: null, HasPodDefinition: true, Instances: [] } as any],
    };
    const node = (x: number) => ({ position: { x, y: 0 }, measured: { width: 100, height: 50 } });

    it('refits when every card is outside the view', async () => {
      flowApi.getNodes.mockReturnValue([node(5000), node(6000)]);
      render(<WorkloadMap tree={tree} root={root} />);

      await vi.waitFor(() => expect(flowApi.fitView).toHaveBeenCalled());
    });

    it('keeps the view when a card is still in it', async () => {
      flowApi.getNodes.mockReturnValue([node(5000), node(100)]);
      render(<WorkloadMap tree={tree} root={root} />);

      await new Promise(resolve => setTimeout(resolve, 50));
      expect(flowApi.fitView).not.toHaveBeenCalled();
    });
  });

  describe('on a touch screen', () => {
    const matchMedia = window.matchMedia;
    afterEach(() => {
      window.matchMedia = matchMedia;
      flowApi.setViewport.mockClear();
    });

    it('has no pan buttons with a mouse', () => {
      render(<WorkloadMap tree={tree} root={root} />);

      expect(screen.queryByLabelText('Pan left')).toBeNull();
      expect(flowProps.slice(-1)[0].panOnDrag).toBe(true);
    });

    it('pans by half the width with the buttons and leaves the swipe to the page', () => {
      window.matchMedia = ((query: string) => ({
        matches: query === '(pointer: coarse)',
        media: query,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
      })) as any;
      render(<WorkloadMap tree={tree} root={root} />);

      fireEvent.click(screen.getByLabelText('Pan right'));
      fireEvent.click(screen.getByLabelText('Pan left'));

      expect(flowApi.setViewport).toHaveBeenNthCalledWith(
        1,
        { x: -300, y: 0, zoom: 1 },
        expect.anything()
      );
      expect(flowApi.setViewport).toHaveBeenNthCalledWith(
        2,
        { x: 300, y: 0, zoom: 1 },
        expect.anything()
      );
      expect(flowProps.slice(-1)[0].panOnDrag).toBe(false);
    });
  });

  it('follows the theme mode', () => {
    const dark = render(
      <ThemeProvider theme={createTheme({ palette: { mode: 'dark' } })}>
        <WorkloadMap tree={tree} root={root} />
      </ThemeProvider>
    );
    expect(screen.getByTestId('flow').getAttribute('data-color-mode')).toBe('dark');
    dark.unmount();

    render(<WorkloadMap tree={tree} root={root} />);
    expect(screen.getByTestId('flow').getAttribute('data-color-mode')).toBe('light');
  });

  it('fits the view with padding, a zoom cap and a name, and keeps the controls off the legend', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    expect(flowProps.slice(-1)[0]).toMatchObject({
      fitView: true,
      fitViewOptions: { padding: 0.15, maxZoom: 1 },
      minZoom: 0.2,
      'aria-label': 'Workload structure map',
    });
    expect(screen.getByTestId('controls').getAttribute('data-position')).toBe('bottom-right');
  });

  it('says so when the definition declares no components', () => {
    render(<WorkloadMap tree={{ Status: null, Children: [] }} root={root} />);

    expect(screen.getByText('This definition declares no components.')).toBeTruthy();
  });

  it('does not say it for a workload with components', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    expect(screen.queryByText('This definition declares no components.')).toBeNull();
  });

  it('does not lay the map out again for a rerender with the same inputs', () => {
    const { rerender } = render(<WorkloadMap tree={tree} root={root} />);
    const first = flowProps.slice(-1)[0].nodes;

    rerender(<WorkloadMap tree={tree} root={root} />);

    expect(flowProps.slice(-1)[0].nodes).toBe(first);
  });
});

describe('WorkloadMap pods', () => {
  const attribution = {
    Pods: [
      {
        Name: 'worker-0',
        Namespace: 'team-nlp',
        Component: 'worker',
        InstanceKey: null,
        Phase: 'Running',
        Ready: true,
      },
    ],
    Unattributed: [{ Name: 'stray', Namespace: 'team-nlp', Reason: 'no component matched' }],
    Components: [
      { Name: 'bert', Ready: 2, Total: 5, Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }] },
      {
        Name: 'worker',
        Ready: 1,
        Total: 3,
        Instances: [{ InstanceKey: null, Ready: 1, Total: 3 }],
      },
    ],
    Warnings: ['chain too long'],
  };
  const pods = {
    attribution,
    warnings: ['ReplicaSet could not be read'],
    nodeNames: { 'team-nlp/worker-0': 'node-a17' },
    loading: false,
  };

  it('offers no toggle where the workload has no pods to list', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    expect(screen.queryByLabelText(/^Pods/)).toBeNull();
  });

  it('is off by default and asks to turn pods on', () => {
    const onShowPodsChange = vi.fn();
    render(<WorkloadMap tree={tree} root={root} onShowPodsChange={onShowPodsChange} />);

    const toggle = screen.getByLabelText(/^Pods/) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(onShowPodsChange).toHaveBeenCalledWith(true);
  });

  it('shows the ready count of a component and its pod cards when on', () => {
    render(
      <WorkloadMap
        tree={tree}
        root={root}
        pods={pods}
        showPods
        onShowPodsChange={() => undefined}
      />
    );

    expect(screen.getByText('2/5 pods')).toBeTruthy();
    expect(screen.getByText('1/3 pods')).toBeTruthy();
    expect(screen.getByText('worker-0')).toBeTruthy();
    expect(screen.getByText('Running \u00b7 node-a17')).toBeTruthy();
    expect(screen.getByTestId('legend-swatch-pod-pending')).toBeTruthy();
  });

  it('shows the pods that matched no component and every warning', () => {
    render(<WorkloadMap tree={tree} root={root} pods={pods} showPods />);

    expect(screen.getByTestId('unattributed-pods').textContent).toContain(
      'stray: no component matched'
    );
    const warnings = screen.getByTestId('pod-warnings').textContent;
    expect(warnings).toContain('ReplicaSet could not be read');
    expect(warnings).toContain('chain too long');
  });

  it('says where the time of the pod read went, once the pods are on', () => {
    const timed = {
      ...pods,
      timings: { podsMs: 190, ownersMs: 450, attributeMs: 210, requests: 6 },
    };
    const { rerender } = render(<WorkloadMap tree={tree} root={root} pods={timed} />);
    expect(screen.queryByTestId('pod-timings')).toBeNull();

    rerender(<WorkloadMap tree={tree} root={root} pods={timed} showPods />);

    expect(screen.getByTestId('pod-timings').textContent).toBe(
      'Pods read in 0.85 s: pod list 0.19 s, owners 0.45 s (6 requests), attribution 0.21 s'
    );
  });

  it('says so when the pods could not be read', () => {
    render(
      <WorkloadMap
        tree={tree}
        root={root}
        pods={{
          attribution: null,
          warnings: [],
          nodeNames: {},
          loading: false,
          error: 'forbidden',
        }}
        showPods
      />
    );

    expect(screen.getByText(/The pods could not be read: forbidden/)).toBeTruthy();
  });

  it('labels the toggle with every pod of the workload, matched to a component or not', () => {
    render(
      <WorkloadMap
        tree={tree}
        root={root}
        pods={pods}
        showPods
        onShowPodsChange={() => undefined}
      />
    );

    expect(screen.getByLabelText('Pods (2)')).toBeTruthy();
  });

  it('draws no pod cards while off', () => {
    render(<WorkloadMap tree={tree} root={root} pods={pods} />);

    expect(screen.queryByText('worker-0')).toBeNull();
    expect(screen.queryByTestId('unattributed-pods')).toBeNull();
  });
});

describe('WorkloadMap pod colours', () => {
  it('draws a running pod in a colour of its own, apart from an instance', () => {
    const theme = createTheme();

    expect(accentColor(theme, 'pod', 'Running')).not.toBe(accentColor(theme, 'instance'));
    expect(accentColor(theme, 'pod', 'Pending')).toBe(theme.palette.warning.main);
    expect(accentColor(theme, 'pod', 'Failed')).toBe(theme.palette.error.main);
  });

  it('tints the card that folds pods away by the worst of them, and not when they run', () => {
    const theme = createTheme();

    expect(accentColor(theme, 'more', 'Failed')).toBe(theme.palette.error.main);
    expect(accentColor(theme, 'more', 'Pending')).toBe(theme.palette.warning.main);
    expect(accentColor(theme, 'more', 'Running')).toBe(theme.palette.divider);
    expect(accentColor(theme, 'more')).toBe(theme.palette.divider);
  });
});

describe('WorkloadMap pod cards', () => {
  const tree: WorkloadTree = {
    Status: null,
    Children: [
      {
        Name: 'worker',
        Kind: { group: '', version: 'v1', kind: 'Pod' },
        HasPodDefinition: true,
        Instances: [
          {
            InstanceKey: null,
            ReplicaKey: null,
            Scale: null,
            ExtractedInstance: null,
            Children: [],
          },
        ],
      },
    ],
  };
  const podsOf = (count: number) => ({
    attribution: {
      Pods: Array.from({ length: count }, (_, index) => ({
        Name: `bert-worker-${index}`,
        Namespace: 'team-nlp',
        Component: 'worker',
        InstanceKey: null,
        Phase: 'Running',
        Ready: true,
      })),
      Unattributed: [],
      Components: [
        {
          Name: 'bert',
          Ready: count,
          Total: count,
          Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }],
        },
        {
          Name: 'worker',
          Ready: count,
          Total: count,
          Instances: [{ InstanceKey: null, Ready: count, Total: count }],
        },
      ],
      Warnings: [],
    },
    warnings: [],
    nodeNames: {},
    loading: false,
  });

  it('keeps the whole name of a pod in its tooltip when the label is shortened', () => {
    render(<WorkloadMap tree={tree} root={root} pods={podsOf(1)} showPods />);

    expect(screen.getByText('\u2026-worker-0')).toBeTruthy();
    expect(screen.getByTitle('bert-worker-0')).toBeTruthy();
  });

  it('shows the count chip on the workload and its components, and not on a pod', () => {
    render(<WorkloadMap tree={tree} root={root} pods={podsOf(2)} showPods />);

    expect(screen.getAllByTestId('map-node-pods')).toHaveLength(2);
    expect(screen.getAllByTestId('map-node-pod')).toHaveLength(2);
  });

  it('folds the pods past the cap into a dashed card without a detail line', () => {
    render(<WorkloadMap tree={tree} root={root} pods={podsOf(10)} showPods />);

    const more = screen.getByTestId('map-node-more');
    expect(more.textContent).toBe('+2 more pods');
    expect(getComputedStyle(more).borderStyle).toBe('dashed');
    expect(screen.getAllByTestId('map-node-pod')).toHaveLength(8);
  });

  it('says the pods are loading', () => {
    render(
      <WorkloadMap
        tree={tree}
        root={root}
        pods={{ attribution: null, warnings: [], nodeNames: {}, loading: true }}
        showPods
      />
    );

    expect(screen.getByText('Loading pods')).toBeTruthy();
  });

  it('updates the pod cards when new pods arrive', () => {
    const { rerender } = render(<WorkloadMap tree={tree} root={root} pods={podsOf(1)} showPods />);
    expect(screen.getAllByTestId('map-node-pod')).toHaveLength(1);

    rerender(<WorkloadMap tree={tree} root={root} pods={podsOf(3)} showPods />);

    expect(screen.getAllByTestId('map-node-pod')).toHaveLength(3);
  });

  it('names the ready count and the whole pod name for a screen reader', () => {
    render(<WorkloadMap tree={tree} root={root} pods={podsOf(2)} showPods />);

    const labels = flowProps.slice(-1)[0].nodes.map((node: any) => node.ariaLabel);
    expect(labels[0]).toContain('2/2 pods ready');
    expect(labels.some((label: string) => label.startsWith('pod, bert-worker-0, '))).toBe(true);
  });

  it('keeps quiet about repeated components while the pods are not read', () => {
    const nested: WorkloadTree = {
      Status: null,
      Children: [
        {
          Name: 'group',
          Kind: null,
          HasPodDefinition: false,
          Instances: ['a', 'b'].map(key => ({
            InstanceKey: key,
            ReplicaKey: null,
            Scale: null,
            ExtractedInstance: null,
            Children: [tree.Children[0]],
          })),
        },
      ],
    };

    render(
      <WorkloadMap
        tree={nested}
        root={root}
        pods={{ attribution: null, warnings: [], nodeNames: {}, loading: false }}
        showPods
      />
    );

    expect(screen.queryByTestId('repeated-components')).toBeNull();
  });

  it('says which components have no pods drawn because they repeat', () => {
    const nested: WorkloadTree = {
      Status: null,
      Children: [
        {
          Name: 'group',
          Kind: null,
          HasPodDefinition: false,
          Instances: ['a', 'b'].map(key => ({
            InstanceKey: key,
            ReplicaKey: null,
            Scale: null,
            ExtractedInstance: null,
            Children: [tree.Children[0]],
          })),
        },
      ],
    };

    render(<WorkloadMap tree={nested} root={root} pods={podsOf(1)} showPods />);

    expect(screen.getByTestId('repeated-components').textContent).toContain('worker');
    expect(screen.queryByTestId('map-node-pod')).toBeNull();
  });

  const inView = { position: { x: 100, y: 0 }, measured: { width: 100, height: 50 } };

  // The row of pods can land outside the view the user has set.
  it('refits when the pod cards appear and when they go', async () => {
    flowApi.getNodes.mockReturnValue([inView]);
    const pods = podsOf(2);
    const { rerender } = render(<WorkloadMap tree={tree} root={root} />);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(flowApi.fitView).not.toHaveBeenCalled();

    rerender(<WorkloadMap tree={tree} root={root} pods={pods} showPods />);
    await vi.waitFor(() => expect(flowApi.fitView).toHaveBeenCalledTimes(1));

    rerender(<WorkloadMap tree={tree} root={root} pods={pods} />);
    await vi.waitFor(() => expect(flowApi.fitView).toHaveBeenCalledTimes(2));
  });

  it('does not refit for a refresh that keeps the pod cards', async () => {
    flowApi.getNodes.mockReturnValue([inView]);
    const { rerender } = render(<WorkloadMap tree={tree} root={root} pods={podsOf(2)} showPods />);

    rerender(<WorkloadMap tree={tree} root={root} pods={podsOf(3)} showPods />);

    await new Promise(resolve => setTimeout(resolve, 50));
    expect(flowApi.fitView).not.toHaveBeenCalled();
  });
});
