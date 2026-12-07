// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import type { ComponentNode, InstanceNode, WorkloadTree } from './karta.types';
import { buildWorkloadMap, ROOT_NODE_ID, scaleRangeLabel } from './workloadMap';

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
    expect(map.nodes[2].data).toMatchObject({ detail: 'instance · Pod · v1', count: 2 });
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
});
