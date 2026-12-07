// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import type { ComponentNode, InstanceNode, WorkloadTree } from './karta.types';
import {
  buildWorkloadMap,
  MAX_PODS_PER_INSTANCE,
  ROOT_NODE_ID,
  scaleRangeLabel,
  type WorkloadMapPod,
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

function podsNamed(count: number): WorkloadMapPod[] {
  return Array.from({ length: count }, (_, index) => ({ name: `pod-${index}`, phase: 'Running' }));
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
    expect(scaleRangeLabel({ maxReplicas: 5 })).toBe('scale 0..5');
  });
});

describe('buildWorkloadMap', () => {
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

  it('shows the scale bounds and the pod resources of a folded component', () => {
    const tree: WorkloadTree = {
      Status: null,
      Children: [
        component('worker', [
          instance({
            Scale: { replicas: 23, minReplicas: 8, maxReplicas: 32 },
            ExtractedInstance: {
              podTemplateSpec: {
                spec: {
                  containers: [
                    {
                      resources: {
                        requests: { cpu: '48', memory: '192Gi', 'nvidia.com/gpu': '8' },
                      },
                    },
                  ],
                },
              },
            },
          }),
        ]),
      ],
    };

    expect(buildWorkloadMap(tree, root).nodes[1].data).toMatchObject({
      detail: 'Pod · v1 · scale 8..32',
      count: 23,
      resources: '48 cpu · 192 Gi · 8 gpu /pod',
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
    expect(map.nodes[2].data).toMatchObject({ detail: 'instance', count: 2 });
    expect(map.nodes[3].data.count).toBeUndefined();
    expect(map.nodes[1].data.count).toBeUndefined();
    expect(map.nodes[1].data.resources).toBeUndefined();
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

  it('draws no pods unless given', () => {
    const tree: WorkloadTree = { Status: null, Children: [component('master', [instance()])] };

    expect(buildWorkloadMap(tree, root).nodes.some(node => node.data.kind === 'pod')).toBe(false);
  });

  describe('pods', () => {
    const tree: WorkloadTree = {
      Status: null,
      Children: [
        component('worker', [instance({ InstanceKey: 'a' }), instance({ InstanceKey: 'b' })]),
      ],
    };
    const instanceId = (index: number) => buildWorkloadMap(tree, root).nodes[2 + index].id;

    it('shows every pod up to the cap, with no summary node', () => {
      const pods = new Map([[instanceId(0), podsNamed(MAX_PODS_PER_INSTANCE)]]);

      const map = buildWorkloadMap(tree, root, pods);

      expect(map.nodes.filter(node => node.data.kind === 'pod')).toHaveLength(
        MAX_PODS_PER_INSTANCE
      );
      expect(map.nodes.some(node => node.data.kind === 'morePods')).toBe(false);
    });

    it('shows the first pods and a +N more node past the cap', () => {
      const pods = new Map([[instanceId(0), podsNamed(MAX_PODS_PER_INSTANCE + 3)]]);

      const map = buildWorkloadMap(tree, root, pods);
      const shown = map.nodes.filter(node => node.data.kind === 'pod');
      const more = map.nodes.filter(node => node.data.kind === 'morePods');

      expect(shown.map(node => node.data.label)).toEqual(
        podsNamed(MAX_PODS_PER_INSTANCE).map(pod => pod.name)
      );
      expect(more.map(node => node.data.label)).toEqual(['+3 more pods']);
      expect(map.edges.filter(edge => edge.source === instanceId(0))).toHaveLength(
        MAX_PODS_PER_INSTANCE + 1
      );
    });

    it('caps each instance on its own', () => {
      const pods = new Map([
        [instanceId(0), podsNamed(MAX_PODS_PER_INSTANCE + 1)],
        [instanceId(1), podsNamed(2)],
      ]);

      const map = buildWorkloadMap(tree, root, pods);

      expect(map.nodes.filter(node => node.data.kind === 'pod')).toHaveLength(
        MAX_PODS_PER_INSTANCE + 2
      );
      expect(map.nodes.filter(node => node.data.kind === 'morePods')).toHaveLength(1);
    });

    it('puts the pods of a folded component under the component', () => {
      const folded: WorkloadTree = { Status: null, Children: [component('master', [instance()])] };
      const componentId = buildWorkloadMap(folded, root).nodes[1].id;

      const map = buildWorkloadMap(folded, root, new Map([[componentId, podsNamed(1)]]));

      expect(map.edges.at(-1)).toMatchObject({ source: componentId });
      expect(map.nodes.at(-1)?.data).toMatchObject({
        kind: 'pod',
        detail: 'Running · unscheduled',
        podPhase: 'Running',
      });
    });

    it('shows where a pod runs, and that one the scheduler has not placed is unscheduled', () => {
      const folded: WorkloadTree = { Status: null, Children: [component('master', [instance()])] };
      const componentId = buildWorkloadMap(folded, root).nodes[1].id;
      const placed = [
        { name: 'a', phase: 'Running', node: 'node-a17' },
        { name: 'b', phase: 'Pending' },
      ];

      const map = buildWorkloadMap(folded, root, new Map([[componentId, placed]]));

      expect(map.nodes.slice(-2).map(node => [node.data.detail, node.data.podPhase])).toEqual([
        ['Running · node-a17', 'Running'],
        ['Pending · unscheduled', 'Pending'],
      ]);
    });
  });
});
