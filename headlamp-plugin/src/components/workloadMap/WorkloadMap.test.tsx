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
  SectionBox: ({ title, children }: any) => (
    <section aria-label={title}>
      <h2>{title}</h2>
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
