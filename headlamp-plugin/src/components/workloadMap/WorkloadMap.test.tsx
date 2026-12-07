// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { cleanup, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { flowProps } = vi.hoisted(() => ({ flowProps: [] as any[] }));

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
  Controls: ({ showInteractive }: any) => (
    <div data-testid="controls" data-interactive={String(showInteractive)} />
  ),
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
          ExtractedInstance: {
            podTemplateSpec: {
              spec: {
                containers: [
                  {
                    resources: { requests: { cpu: '48', memory: '192Gi', 'nvidia.com/gpu': '8' } },
                  },
                ],
              },
            },
          },
          Children: [],
        },
      ],
    },
  ],
};

beforeEach(() => {
  flowProps.length = 0;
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

  it('shows the values of a component: kind, count, scale bounds and pod resources', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    const card = screen.getByTestId('map-node-component').textContent;
    expect(card).toContain('Pod · v1 · scale 2..9');
    expect(card).toContain('x3');
    expect(card).toContain('48 cpu · 192 Gi · 8 gpu /pod');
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

  it('explains the colours, and the pod ones only when pods are drawn', () => {
    const { unmount } = render(<WorkloadMap tree={tree} root={root} />);
    const legend = () => screen.getByTestId('map-legend').textContent;

    expect(legend()).toBe('workloadcomponentinstance');
    unmount();

    const componentId = (() => {
      render(<WorkloadMap tree={tree} root={root} />);
      return flowProps.slice(-1)[0].nodes[1].id;
    })();
    cleanup();
    render(
      <WorkloadMap
        tree={tree}
        root={root}
        pods={new Map([[componentId, [{ name: 'p0', phase: 'Running' }]]])}
      />
    );
    expect(legend()).toBe('workloadcomponentinstancepod runningpod pendingpod failed');
  });

  it('colours the root with the status chip buckets', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    expect(screen.getByText('Running').getAttribute('data-status')).toBe('success');
    expect(screen.getByText('Degraded').getAttribute('data-status')).toBe('warning');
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

    expect(flowProps.slice(-1)[0]).toMatchObject({
      nodesDraggable: false,
      nodesConnectable: false,
      elementsSelectable: false,
    });
  });

  it('follows the theme mode', () => {
    render(<WorkloadMap tree={tree} root={root} />);

    expect(screen.getByTestId('flow').getAttribute('data-color-mode')).toBe('light');
  });

  it('draws pods under their instance and caps them', () => {
    const base = render(<WorkloadMap tree={tree} root={root} />);
    const componentId = flowProps.slice(-1)[0].nodes[1].id;
    base.unmount();
    const pods = new Map([
      [
        componentId,
        Array.from({ length: 10 }, (_, index) => ({ name: `p${index}`, phase: 'Running' })),
      ],
    ]);

    render(<WorkloadMap tree={tree} root={root} pods={pods} />);

    expect(screen.getAllByTestId('map-node-pod')).toHaveLength(8);
    expect(screen.getByTestId('map-node-morePods').textContent).toContain('+2 more pods');
  });

  it('does not lay the map out again for a rerender with the same inputs', () => {
    const { rerender } = render(<WorkloadMap tree={tree} root={root} />);
    const first = flowProps.slice(-1)[0].nodes;

    rerender(<WorkloadMap tree={tree} root={root} />);

    expect(flowProps.slice(-1)[0].nodes).toBe(first);
  });
});
