// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import type {
  AttributedPod,
  ComponentNode,
  InstanceNode,
  PodAttribution,
  WorkloadTree,
} from '../lib/karta/karta.types';
import {
  buildWorkloadMap,
  MAX_PODS_PER_INSTANCE,
  ROOT_NODE_ID,
  scaleRangeLabel,
} from './workloadMap';

const root = { name: 'train', kind: 'PyTorchJob', phases: ['Running'] };

function instance(overrides: Partial<InstanceNode> = {}): InstanceNode {
  return {
    InstanceKey: null,
    ReplicaKey: null,
    Scale: null,
    ExtractedInstance: null,
    Children: [],
    ...overrides,
  };
}

function component(name: string, instances: InstanceNode[], kind = 'Pod'): ComponentNode {
  return {
    Name: name,
    Kind: { group: '', version: 'v1', kind },
    HasPodDefinition: true,
    Instances: instances,
  };
}

describe('scaleRangeLabel', () => {
  it('is undefined without a scale or without bounds', () => {
    expect(scaleRangeLabel(null)).toBeUndefined();
    expect(scaleRangeLabel({})).toBeUndefined();
    expect(scaleRangeLabel({ replicas: 3 })).toBeUndefined();
  });

  it('shows the bounds, open on the side that has none', () => {
    expect(scaleRangeLabel({ replicas: 2, minReplicas: 8, maxReplicas: 32 })).toBe('scale 8..32');
    expect(scaleRangeLabel({ minReplicas: 1 })).toBe('scale 1..');
    expect(scaleRangeLabel({ maxReplicas: 5 })).toBe('max 5');
  });
});

describe('buildWorkloadMap', () => {
  it('names a component that came without a name by its position', () => {
    const map = buildWorkloadMap(
      { Status: null, Children: [{ ...component('', [instance()]), Name: '' }] },
      root
    );

    expect(map.nodes[1].data.label).toBe('component 1');
  });

  // The engine serializes its nil slices as null.
  it('reads the null children and instances of the engine as none', () => {
    expect(() =>
      buildWorkloadMap({ Status: null, Children: null } as unknown as WorkloadTree, root)
    ).not.toThrow();

    const map = buildWorkloadMap(
      {
        Status: null,
        Children: [
          { ...component('empty', []), Instances: null },
          component('keyed', [
            instance({ InstanceKey: 'a', Children: null } as unknown as Partial<InstanceNode>),
          ]),
        ],
      } as unknown as WorkloadTree,
      root
    );

    expect(map.nodes.map(node => node.data.label)).toEqual([
      'PyTorchJob · train',
      'empty',
      'keyed',
      'a',
    ]);
  });

  it('holds only the root for a tree without components', () => {
    const map = buildWorkloadMap({ Status: null, Children: [] }, root);

    expect(map.edges).toEqual([]);
    expect(map.nodes).toEqual([
      {
        id: ROOT_NODE_ID,
        data: {
          kind: 'root',
          label: 'PyTorchJob · train',
          detail: undefined,
          phases: ['Running'],
          statusError: undefined,
        },
      },
    ]);
  });

  it('shows the namespace under the workload, when it has one', () => {
    const map = buildWorkloadMap(
      { Status: null, Children: [] },
      { ...root, namespace: 'team-nlp' }
    );

    expect(map.nodes[0].data).toMatchObject({ label: 'PyTorchJob · train', detail: 'team-nlp' });
  });

  it('carries the status error on the root', () => {
    const map = buildWorkloadMap({ Status: null, Children: [] }, { ...root, statusError: 'boom' });

    expect(map.nodes[0].data.statusError).toBe('boom');
  });

  it('folds a single unkeyed instance into its component', () => {
    const tree: WorkloadTree = {
      Status: null,
      Children: [component('master', [instance({ Scale: { replicas: 1 } })])],
    };

    const map = buildWorkloadMap(tree, root);

    expect(map.nodes.map(node => node.data.kind)).toEqual(['root', 'component']);
    expect(map.nodes[1].data).toMatchObject({
      label: 'master',
      detail: 'Pod · v1',
      count: 1,
    });
    expect(map.edges).toHaveLength(1);
  });

  it('shows the group of a component kind, and nothing for a logical component', () => {
    const tree: WorkloadTree = {
      Status: null,
      Children: [
        {
          Name: 'job',
          Kind: { group: 'batch', version: 'v1', kind: 'Job' },
          HasPodDefinition: false,
          Instances: [instance()],
        },
        { Name: 'logical', Kind: null, HasPodDefinition: false, Instances: [instance()] },
      ],
    };

    const map = buildWorkloadMap(tree, root);

    expect(map.nodes[1].data.detail).toBe('Job · batch/v1');
    expect(map.nodes[2].data.detail).toBeUndefined();
  });

  it('shows the scale bounds of a folded component', () => {
    const tree: WorkloadTree = {
      Status: null,
      Children: [
        component('worker', [
          instance({
            Scale: { replicas: 23, minReplicas: 8, maxReplicas: 32 },
          }),
        ]),
      ],
    };

    expect(buildWorkloadMap(tree, root).nodes[1].data).toMatchObject({
      detail: 'Pod · v1 · scale 8..32',
      count: 23,
    });
  });

  it('keeps one node per instance of a keyed component', () => {
    const tree: WorkloadTree = {
      Status: null,
      Children: [
        component('worker', [
          instance({ InstanceKey: 'a', Scale: { replicas: 2 } }),
          instance({ InstanceKey: 'b', ReplicaKey: 'r1' }),
        ]),
      ],
    };

    const map = buildWorkloadMap(tree, root);

    expect(map.nodes.map(node => [node.data.kind, node.data.label])).toEqual([
      ['root', 'PyTorchJob · train'],
      ['component', 'worker'],
      ['instance', 'a'],
      ['instance', 'b / r1'],
    ]);
    expect(map.nodes[2].data).toMatchObject({ detail: 'instance · Pod · v1', count: 2 });
    expect(map.nodes[3].data.count).toBeUndefined();
    expect(map.nodes[1].data.count).toBeUndefined();
  });

  it('keeps the instance of a component with only a replica key', () => {
    const tree: WorkloadTree = {
      Status: null,
      Children: [component('worker', [instance({ ReplicaKey: 'r1' })])],
    };

    const map = buildWorkloadMap(tree, root);

    expect(map.nodes.map(node => node.data.kind)).toEqual(['root', 'component', 'instance']);
  });

  it('numbers an instance that has no key to tell it by when it is not alone', () => {
    const tree: WorkloadTree = {
      Status: null,
      Children: [component('worker', [instance(), instance()])],
    };

    const map = buildWorkloadMap(tree, root);

    expect(map.nodes.slice(2).map(node => node.data.label)).toEqual(['instance 1', 'instance 2']);
  });

  it('hangs child components under the instance, folded or not', () => {
    const tree: WorkloadTree = {
      Status: null,
      Children: [
        component('group', [instance({ Children: [component('inner', [instance()])] })]),
        component('sharded', [
          instance({ InstanceKey: 'x', Children: [component('leaf', [instance()])] }),
        ]),
      ],
    };

    const map = buildWorkloadMap(tree, root);
    const idOf = (label: string) => map.nodes.find(node => node.data.label === label)!.id;
    const parentOf = (label: string) => map.edges.find(edge => edge.target === idOf(label))!.source;

    expect(parentOf('inner')).toBe(idOf('group'));
    expect(parentOf('leaf')).toBe(idOf('x'));
    expect(parentOf('x')).toBe(idOf('sharded'));
  });

  it('gives every node a unique id, including same-named siblings', () => {
    const tree: WorkloadTree = {
      Status: null,
      Children: [
        component('worker', [instance({ InstanceKey: 'a' }), instance({ InstanceKey: 'a' })]),
        component('worker', [instance()]),
      ],
    };

    const map = buildWorkloadMap(tree, root);

    expect(new Set(map.nodes.map(node => node.id)).size).toBe(map.nodes.length);
    expect(new Set(map.edges.map(edge => edge.id)).size).toBe(map.edges.length);
  });

  it('keeps the id of an instance when another one appears before it', () => {
    const idsOf = (keys: string[]) =>
      buildWorkloadMap(
        {
          Status: null,
          Children: [
            component(
              'worker',
              keys.map(key => instance({ InstanceKey: key }))
            ),
          ],
        },
        root
      ).nodes.map(node => [node.data.label, node.id]);

    const before = Object.fromEntries(idsOf(['small', 'large']));
    const after = Object.fromEntries(idsOf(['alpha', 'small', 'large']));

    expect(after.small).toBe(before.small);
    expect(after.large).toBe(before.large);
  });

  it('gives a unique id to a card whose key holds the separators of an id', () => {
    const child = component('c', [instance()]);
    const tree: WorkloadTree = {
      Status: null,
      Children: [
        component('group', [
          instance({ InstanceKey: 'a', Children: [child] }),
          instance({ InstanceKey: 'a/0:c' }),
        ]),
      ],
    };

    const ids = buildWorkloadMap(tree, root).nodes.map(node => node.id);

    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('buildWorkloadMap with pods', () => {
  const pod = (
    name: string,
    component: string,
    key: string | null,
    ready = true
  ): AttributedPod => ({
    Name: name,
    Namespace: 'ns',
    Component: component,
    InstanceKey: key,
    Phase: ready ? 'Running' : 'Pending',
    Ready: ready,
  });
  const attribution = (overrides: Partial<PodAttribution> = {}): PodAttribution => ({
    Pods: [],
    Unattributed: [],
    Components: [],
    Warnings: [],
    ...overrides,
  });
  const tree: WorkloadTree = {
    Status: null,
    Children: [
      component('driver', [instance()]),
      component('workers', [instance({ InstanceKey: 'a' }), instance({ InstanceKey: 'b' })]),
      component('idle', [instance()]),
    ],
  };

  it('puts no counts on a card without attribution', () => {
    const { nodes } = buildWorkloadMap(tree, root);

    expect(nodes.every(node => node.data.ready === undefined)).toBe(true);
  });

  it('puts ready and total on components and instances, and zero on a component with no pods', () => {
    const { nodes } = buildWorkloadMap(tree, root, {
      attribution: attribution({
        Components: [
          {
            Name: 'job',
            Ready: 3,
            Total: 4,
            Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }],
          },
          {
            Name: 'driver',
            Ready: 1,
            Total: 1,
            Instances: [{ InstanceKey: null, Ready: 1, Total: 1 }],
          },
          {
            Name: 'workers',
            Ready: 2,
            Total: 3,
            Instances: [
              { InstanceKey: 'a', Ready: 2, Total: 2 },
              { InstanceKey: 'b', Ready: 0, Total: 1 },
            ],
          },
          {
            Name: 'idle',
            Ready: 0,
            Total: 0,
            Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }],
          },
        ],
      }),
    });

    const counts = nodes.map(node => [
      node.data.label,
      node.data.kind,
      node.data.ready,
      node.data.total,
    ]);
    expect(counts).toEqual([
      ['PyTorchJob \u00b7 train', 'root', 3, 4],
      ['driver', 'component', 1, 1],
      ['workers', 'component', 2, 3],
      ['a', 'instance', 2, 2],
      ['b', 'instance', 0, 1],
      ['idle', 'component', 0, 0],
    ]);
  });

  it('puts the pods of the root component on the workload card', () => {
    const { nodes, edges } = buildWorkloadMap(tree, root, {
      showPods: true,
      nodeNames: { 'ns/train-abc': 'node-a17' },
      attribution: attribution({
        Pods: [pod('train-abc', 'job', null)],
        Components: [
          {
            Name: 'job',
            Ready: 1,
            Total: 1,
            Instances: [{ InstanceKey: null, Ready: 1, Total: 1 }],
          },
        ],
      }),
    });

    const card = nodes.find(node => node.data.kind === 'pod')!;
    expect(edges.find(edge => edge.target === card.id)!.source).toBe(ROOT_NODE_ID);
    expect(card.data).toMatchObject({
      label: '\u2026-abc',
      fullName: 'train-abc',
      detail: 'Running \u00b7 node-a17',
    });
    expect(nodes[0].data).toMatchObject({ ready: 1, total: 1 });
  });

  it('says a pod without a node is unscheduled', () => {
    const { nodes } = buildWorkloadMap(tree, root, {
      showPods: true,
      attribution: attribution({
        Pods: [pod('p', 'job', null, false)],
        Components: [
          {
            Name: 'job',
            Ready: 0,
            Total: 1,
            Instances: [{ InstanceKey: null, Ready: 0, Total: 1 }],
          },
        ],
      }),
    });

    expect(nodes.find(node => node.data.kind === 'pod')!.data.detail).toBe(
      'Pending \u00b7 unscheduled'
    );
  });

  it('adds no pod cards while the toggle is off', () => {
    const { nodes } = buildWorkloadMap(tree, root, {
      attribution: attribution({ Pods: [pod('d-0', 'driver', null)] }),
    });

    expect(nodes.some(node => node.data.kind === 'pod')).toBe(false);
  });

  it('adds a pod card under its instance, or under a folded component', () => {
    const { nodes, edges } = buildWorkloadMap(tree, root, {
      showPods: true,
      attribution: attribution({
        Pods: [
          pod('d-0', 'driver', null),
          pod('w-a', 'workers', 'a'),
          pod('w-b', 'workers', 'b', false),
        ],
      }),
    });

    const parentOf = (label: string) => {
      const id = nodes.find(node => node.data.label === label)!.id;
      const parent = edges.find(edge => edge.target === id)!.source;
      return nodes.find(node => node.id === parent)!.data.label;
    };
    expect(parentOf('d-0')).toBe('driver');
    expect(parentOf('w-a')).toBe('a');
    expect(parentOf('w-b')).toBe('b');
    expect(nodes.find(node => node.data.label === 'w-b')!.data.podPhase).toBe('Pending');
  });

  it('caps the pods of an instance and counts the rest in a more card', () => {
    const many = Array.from({ length: MAX_PODS_PER_INSTANCE + 3 }, (_, index) =>
      pod(`w-${index}`, 'workers', 'a')
    );

    const { nodes } = buildWorkloadMap(tree, root, {
      showPods: true,
      attribution: attribution({ Pods: many }),
    });

    expect(nodes.filter(node => node.data.kind === 'pod')).toHaveLength(MAX_PODS_PER_INSTANCE);
    expect(nodes.filter(node => node.data.kind === 'more').map(node => node.data.label)).toEqual([
      '+3 more pods',
    ]);
  });

  it('does not add a more card at the cap', () => {
    const exact = Array.from({ length: MAX_PODS_PER_INSTANCE }, (_, index) =>
      pod(`w-${index}`, 'workers', 'a')
    );

    const { nodes } = buildWorkloadMap(tree, root, {
      showPods: true,
      attribution: attribution({ Pods: exact }),
    });

    expect(nodes.some(node => node.data.kind === 'more')).toBe(false);
  });
});

describe('buildWorkloadMap with a component that repeats', () => {
  const pod = (name: string, component: string, key: string | null): AttributedPod => ({
    Name: name,
    Namespace: 'ns',
    Component: component,
    InstanceKey: key,
    Phase: 'Running',
    Ready: true,
  });
  const nested: WorkloadTree = {
    Status: null,
    Children: [
      component('group', [
        instance({ InstanceKey: 'a', Children: [component('worker', [instance()])] }),
        instance({ InstanceKey: 'b', Children: [component('worker', [instance()])] }),
      ]),
    ],
  };
  const attributed: PodAttribution = {
    Pods: [pod('w-0', 'worker', null)],
    Unattributed: [],
    Warnings: [],
    Components: [
      { Name: 'job', Ready: 1, Total: 1, Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }] },
      {
        Name: 'group',
        Ready: 1,
        Total: 1,
        Instances: [
          { InstanceKey: 'a', Ready: 0, Total: 0 },
          { InstanceKey: 'b', Ready: 0, Total: 0 },
        ],
      },
      {
        Name: 'worker',
        Ready: 1,
        Total: 1,
        Instances: [{ InstanceKey: null, Ready: 1, Total: 1 }],
      },
    ],
  };

  it('names the components that repeat', () => {
    const map = buildWorkloadMap(nested, root, { attribution: attributed, showPods: true });

    expect(map.repeatedComponents).toEqual(['worker']);
  });

  it('draws the pods and the counts of a repeated component under no parent', () => {
    const { nodes } = buildWorkloadMap(nested, root, { attribution: attributed, showPods: true });

    expect(nodes.filter(node => node.data.kind === 'pod')).toEqual([]);
    const workers = nodes.filter(node => node.data.label === 'worker');
    expect(workers).toHaveLength(2);
    expect(workers.every(node => node.data.ready === undefined)).toBe(true);
  });

  it('keeps the counts of the components above it', () => {
    const { nodes } = buildWorkloadMap(nested, root, { attribution: attributed, showPods: true });

    expect(nodes.find(node => node.data.label === 'group')!.data).toMatchObject({
      ready: 1,
      total: 1,
    });
  });

  it('reports no repeated component for a tree whose names are unique', () => {
    expect(
      buildWorkloadMap({ Status: null, Children: [component('a', [instance()])] }, root)
        .repeatedComponents
    ).toEqual([]);
  });
});

describe('buildWorkloadMap with finished pods', () => {
  const pod = (component: string, key: string | null, phase: string): AttributedPod => ({
    Name: `${component}-${key ?? 'x'}-${phase}`,
    Namespace: 'ns',
    Component: component,
    InstanceKey: key,
    Phase: phase,
    Ready: phase === 'Running',
  });
  const rollup = (pods: AttributedPod[], components: PodAttribution['Components']) => ({
    Pods: pods,
    Unattributed: [],
    Warnings: [],
    Components: components,
  });
  const kinds = (nodes: { data: { kind: string; finished?: number } }[], kind: string) =>
    nodes.filter(node => node.data.kind === kind).map(node => node.data.finished);

  it('counts the finished pods of a component and of the workload', () => {
    const tree: WorkloadTree = { Status: null, Children: [component('job', [instance()])] };
    const attribution = rollup(
      [pod('job', null, 'Succeeded'), pod('job', null, 'Succeeded'), pod('job', null, 'Running')],
      [
        {
          Name: 'train',
          Ready: 1,
          Total: 3,
          Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }],
        },
        { Name: 'job', Ready: 1, Total: 3, Instances: [{ InstanceKey: null, Ready: 1, Total: 3 }] },
      ]
    );

    const { nodes } = buildWorkloadMap(tree, root, { attribution });

    expect(kinds(nodes, 'root')).toEqual([2]);
    expect(kinds(nodes, 'component')).toEqual([2]);
  });

  it('counts the finished pods of each keyed instance on its own', () => {
    const tree: WorkloadTree = {
      Status: null,
      Children: [
        component('job', [instance({ InstanceKey: 'a' }), instance({ InstanceKey: 'b' })]),
      ],
    };
    const attribution = rollup(
      [pod('job', 'a', 'Succeeded'), pod('job', 'b', 'Succeeded'), pod('job', 'b', 'Succeeded')],
      [
        {
          Name: 'train',
          Ready: 0,
          Total: 3,
          Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }],
        },
        {
          Name: 'job',
          Ready: 0,
          Total: 3,
          Instances: [
            { InstanceKey: 'a', Ready: 0, Total: 1 },
            { InstanceKey: 'b', Ready: 0, Total: 2 },
          ],
        },
      ]
    );

    const { nodes } = buildWorkloadMap(tree, root, { attribution });

    expect(kinds(nodes, 'instance')).toEqual([1, 2]);
    expect(kinds(nodes, 'component')).toEqual([3]);
  });

  // The rollup of an instance with children may count the pods of those children,
  // which the tree cannot split, so the card says nothing about finished pods.
  it('leaves the finished count out of an instance that has children', () => {
    const tree: WorkloadTree = {
      Status: null,
      Children: [
        component('group', [
          instance({ InstanceKey: 'a', Children: [component('leaf', [instance()])] }),
          instance({ InstanceKey: 'b' }),
        ]),
      ],
    };
    const attribution = rollup(
      [pod('leaf', null, 'Succeeded')],
      [
        {
          Name: 'train',
          Ready: 0,
          Total: 1,
          Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }],
        },
        {
          Name: 'group',
          Ready: 0,
          Total: 1,
          Instances: [
            { InstanceKey: 'a', Ready: 0, Total: 1 },
            { InstanceKey: 'b', Ready: 0, Total: 0 },
          ],
        },
        {
          Name: 'leaf',
          Ready: 0,
          Total: 1,
          Instances: [{ InstanceKey: null, Ready: 0, Total: 1 }],
        },
      ]
    );

    const { nodes } = buildWorkloadMap(tree, root, { attribution });

    expect(kinds(nodes, 'instance')).toEqual([undefined, 0]);
    expect(kinds(nodes, 'component')).toEqual([1, 1]);
  });

  it('leaves the finished count out of a component that has a repeated name below', () => {
    const repeated = (parent: string) =>
      component(parent, [instance({ Children: [component('worker', [instance()])] })]);
    const tree: WorkloadTree = { Status: null, Children: [repeated('left'), repeated('right')] };
    const attribution = rollup(
      [pod('worker', null, 'Succeeded')],
      [
        {
          Name: 'train',
          Ready: 0,
          Total: 1,
          Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }],
        },
        {
          Name: 'left',
          Ready: 0,
          Total: 1,
          Instances: [{ InstanceKey: null, Ready: 0, Total: 1 }],
        },
        {
          Name: 'right',
          Ready: 0,
          Total: 0,
          Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }],
        },
        {
          Name: 'worker',
          Ready: 0,
          Total: 1,
          Instances: [{ InstanceKey: null, Ready: 0, Total: 1 }],
        },
      ]
    );

    const { nodes } = buildWorkloadMap(tree, root, { attribution, showPods: true });

    expect(kinds(nodes, 'component')).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe('buildWorkloadMap with instances that share a key', () => {
  const attribution: PodAttribution = {
    Pods: [0, 1].map(index => ({
      Name: `train-worker-${index}`,
      Namespace: 'ns',
      Component: 'worker',
      InstanceKey: null,
      Phase: 'Running',
      Ready: true,
    })),
    Unattributed: [],
    Warnings: [],
    Components: [
      { Name: 'train', Ready: 2, Total: 2, Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }] },
      {
        Name: 'worker',
        Ready: 2,
        Total: 2,
        Instances: [{ InstanceKey: null, Ready: 2, Total: 2 }],
      },
    ],
  };
  const tree: WorkloadTree = {
    Status: null,
    Children: [
      component('worker', [instance({ ReplicaKey: 'r0' }), instance({ ReplicaKey: 'r1' })]),
    ],
  };

  // The rollup has one entry for the key they share, so each would show all pods.
  it('draws no pods or counts on them, and says so', () => {
    const map = buildWorkloadMap(tree, root, { attribution, showPods: true });

    expect(map.nodes.some(node => node.data.kind === 'pod')).toBe(false);
    const instances = map.nodes.filter(node => node.data.kind === 'instance');
    expect(instances.map(node => node.data.total)).toEqual([undefined, undefined]);
    expect(map.repeatedComponents).toEqual(['worker']);
  });

  it('keeps the count of the component they belong to', () => {
    const map = buildWorkloadMap(tree, root, { attribution, showPods: true });

    expect(map.nodes.find(node => node.data.kind === 'component')?.data.total).toBe(2);
  });
});

describe('buildWorkloadMap with a pod no component claimed', () => {
  // The root rollup counts the pods that were attributed, so its finished figure
  // is taken from the same pods and the chip stays in step with the total.
  it('counts the finished pods of the root from the attributed pods only', () => {
    const attribution: PodAttribution = {
      Pods: [
        {
          Name: 'train-a',
          Namespace: 'ns',
          Component: 'train',
          InstanceKey: null,
          Phase: 'Succeeded',
          Ready: false,
        },
      ],
      Unattributed: [{ Name: 'stray', Namespace: 'ns', Reason: 'no component matched' }],
      Warnings: [],
      Components: [
        {
          Name: 'train',
          Ready: 0,
          Total: 1,
          Instances: [{ InstanceKey: null, Ready: 0, Total: 1 }],
        },
      ],
    };

    const { nodes } = buildWorkloadMap({ Status: null, Children: [] }, root, { attribution });

    expect(nodes[0].data.total).toBe(1);
    expect(nodes[0].data.finished).toBe(1);
  });
});

describe('buildWorkloadMap with pods past the cap', () => {
  const pod = (name: string, phase: string): AttributedPod => ({
    Name: `train-${name}`,
    Namespace: 'ns',
    Component: 'worker',
    InstanceKey: null,
    Phase: phase,
    Ready: phase === 'Running',
  });
  const tree: WorkloadTree = { Status: null, Children: [component('worker', [instance()])] };
  const attributionOf = (pods: AttributedPod[]): PodAttribution => ({
    Pods: pods,
    Unattributed: [],
    Warnings: [],
    Components: [
      {
        Name: 'train',
        Ready: 0,
        Total: pods.length,
        Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }],
      },
      {
        Name: 'worker',
        Ready: pods.filter(p => p.Ready).length,
        Total: pods.length,
        Instances: [{ InstanceKey: null, Ready: 0, Total: pods.length }],
      },
    ],
  });
  const podNodes = (map: ReturnType<typeof buildWorkloadMap>) =>
    map.nodes.filter(node => node.data.kind === 'pod');

  it('shows a failed pod that sorts last by name before the cap, not behind it', () => {
    const pods = [
      ...Array.from({ length: 9 }, (_, index) => pod(`a${index}`, 'Running')),
      pod('zzz', 'Failed'),
    ];

    const map = buildWorkloadMap(tree, root, { attribution: attributionOf(pods), showPods: true });

    expect(podNodes(map)).toHaveLength(MAX_PODS_PER_INSTANCE);
    expect(podNodes(map)[0].data.podPhase).toBe('Failed');
    expect(map.nodes.find(node => node.data.kind === 'more')?.data.label).toBe('+2 more pods');
  });

  it('puts failed pods before pending ones, and pending before running', () => {
    const pods = [pod('a', 'Running'), pod('b', 'Pending'), pod('c', 'Failed')];

    const map = buildWorkloadMap(tree, root, { attribution: attributionOf(pods), showPods: true });

    expect(podNodes(map).map(node => node.data.podPhase)).toEqual(['Failed', 'Pending', 'Running']);
  });

  it('says what the folded pods are when they are not all running', () => {
    const pods = Array.from({ length: 12 }, (_, index) => pod(`a${index}`, 'Failed'));

    const map = buildWorkloadMap(tree, root, { attribution: attributionOf(pods), showPods: true });
    const more = map.nodes.find(node => node.data.kind === 'more');

    expect(more?.data.label).toBe('+4 more pods, 4 Failed');
    expect(more?.data.podPhase).toBe('Failed');
  });
});

describe('buildWorkloadMap with pods that are starting', () => {
  it('counts the pending pods of a component, a leaf instance and the workload', () => {
    const pods: AttributedPod[] = ['a', 'b', 'c'].map(name => ({
      Name: `train-${name}`,
      Namespace: 'ns',
      Component: 'worker',
      InstanceKey: 'g',
      Phase: name === 'c' ? 'Running' : 'Pending',
      Ready: name === 'c',
    }));
    const attribution: PodAttribution = {
      Pods: pods,
      Unattributed: [],
      Warnings: [],
      Components: [
        {
          Name: 'train',
          Ready: 1,
          Total: 3,
          Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }],
        },
        {
          Name: 'worker',
          Ready: 1,
          Total: 3,
          Instances: [{ InstanceKey: 'g', Ready: 1, Total: 3 }],
        },
      ],
    };
    const tree: WorkloadTree = {
      Status: null,
      Children: [
        component('worker', [instance({ InstanceKey: 'g' }), instance({ InstanceKey: 'h' })]),
      ],
    };

    const { nodes } = buildWorkloadMap(tree, root, { attribution });

    expect(nodes.map(node => node.data.pending)).toEqual([2, 2, 2, undefined]);
  });
});

describe('buildWorkloadMap with an instance whose key is empty', () => {
  // The engine reads an empty key as a key, so the pods it matches carry it.
  it('keeps the instance, and the pods under it', () => {
    const attribution: PodAttribution = {
      Pods: [
        {
          Name: 'train-a',
          Namespace: 'ns',
          Component: 'worker',
          InstanceKey: '',
          Phase: 'Running',
          Ready: true,
        },
      ],
      Unattributed: [],
      Warnings: [],
      Components: [
        {
          Name: 'train',
          Ready: 1,
          Total: 1,
          Instances: [{ InstanceKey: null, Ready: 0, Total: 0 }],
        },
        {
          Name: 'worker',
          Ready: 1,
          Total: 1,
          Instances: [{ InstanceKey: '', Ready: 1, Total: 1 }],
        },
      ],
    };
    const tree: WorkloadTree = {
      Status: null,
      Children: [component('worker', [instance({ InstanceKey: '' })])],
    };

    const { nodes } = buildWorkloadMap(tree, root, { attribution, showPods: true });

    expect(nodes.filter(node => node.data.kind === 'instance')).toHaveLength(1);
    expect(nodes.filter(node => node.data.kind === 'pod')).toHaveLength(1);
  });
});
