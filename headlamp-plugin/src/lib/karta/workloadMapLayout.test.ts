// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import type { WorkloadMap } from './workloadMap';
import { layoutWorkloadMap, nodeSize } from './workloadMapLayout';

const node = (id: string, kind: WorkloadMap['nodes'][number]['data']['kind']) => ({
  id,
  data: { kind, label: id },
});

describe('nodeSize', () => {
  it('is taller for a card with a resources line, and no wider', () => {
    const plain = nodeSize({ kind: 'instance', label: 'a' });
    const withResources = nodeSize({ kind: 'instance', label: 'a', resources: '1 cpu /pod' });

    expect(withResources.height).toBeGreaterThan(plain.height);
    expect(withResources.width).toBe(plain.width);
  });

  it('gives every kind of card a size', () => {
    (['root', 'component', 'instance', 'pod', 'morePods'] as const).forEach(kind => {
      const { width, height } = nodeSize({ kind, label: kind });
      expect(width).toBeGreaterThan(0);
      expect(height).toBeGreaterThan(0);
    });
  });
});

describe('layoutWorkloadMap', () => {
  it('reserves the taller size for a card with a resources line', () => {
    const map: WorkloadMap = {
      nodes: [
        { id: 'a', data: { kind: 'instance', label: 'a', resources: '1 cpu /pod' } },
        { id: 'b', data: { kind: 'instance', label: 'b' } },
      ],
      edges: [],
    };

    const [a, b] = layoutWorkloadMap(map);

    expect(a.height).toBeGreaterThan(b.height);
  });

  it('returns nothing for an empty map', () => {
    expect(layoutWorkloadMap({ nodes: [], edges: [] })).toEqual([]);
  });

  it('places a lone node and reports its size', () => {
    const [only] = layoutWorkloadMap({ nodes: [node('root', 'root')], edges: [] });

    expect(only).toMatchObject({ id: 'root', ...nodeSize({ kind: 'root', label: 'root' }) });
    expect(only.x).toBeGreaterThanOrEqual(0);
    expect(only.y).toBeGreaterThanOrEqual(0);
  });

  it('puts each level below its parent and siblings side by side', () => {
    const map: WorkloadMap = {
      nodes: [
        node('root', 'root'),
        node('a', 'component'),
        node('b', 'component'),
        node('a1', 'instance'),
      ],
      edges: [
        { id: 'root->a', source: 'root', target: 'a' },
        { id: 'root->b', source: 'root', target: 'b' },
        { id: 'a->a1', source: 'a', target: 'a1' },
      ],
    };

    const positioned = Object.fromEntries(layoutWorkloadMap(map).map(n => [n.id, n]));

    expect(positioned.a.y).toBeGreaterThan(positioned.root.y + positioned.root.height);
    expect(positioned.a.y).toBe(positioned.b.y);
    expect(positioned.a.x).not.toBe(positioned.b.x);
    expect(positioned.a1.y).toBeGreaterThan(positioned.a.y + positioned.a.height);
  });

  it('centres a parent over its only child', () => {
    const map: WorkloadMap = {
      nodes: [node('root', 'root'), node('a', 'component')],
      edges: [{ id: 'root->a', source: 'root', target: 'a' }],
    };

    const [parent, child] = layoutWorkloadMap(map);

    expect(parent.x + parent.width / 2).toBeCloseTo(child.x + child.width / 2);
  });

  it('keeps siblings in the order of the edges, left to right', () => {
    const ids = ['chief', 'worker', 'ps', 'evaluator'];
    const map: WorkloadMap = {
      nodes: [node('root', 'root'), ...ids.map(id => node(id, 'component'))],
      edges: ids.map(id => ({ id: `root->${id}`, source: 'root', target: id })),
    };

    const row = layoutWorkloadMap(map).filter(n => ids.includes(n.id));

    expect(row.sort((left, right) => left.x - right.x).map(n => n.id)).toEqual(ids);
  });

  it('keeps the order of the children inside every subtree', () => {
    const map: WorkloadMap = {
      nodes: [
        node('root', 'root'),
        node('g', 'component'),
        node('i1', 'instance'),
        node('i2', 'instance'),
        node('i3', 'instance'),
        node('leaf-a', 'component'),
        node('leaf-b', 'component'),
      ],
      edges: [
        { id: 'root->g', source: 'root', target: 'g' },
        { id: 'g->i1', source: 'g', target: 'i1' },
        { id: 'g->i2', source: 'g', target: 'i2' },
        { id: 'g->i3', source: 'g', target: 'i3' },
        { id: 'i2->leaf-a', source: 'i2', target: 'leaf-a' },
        { id: 'i2->leaf-b', source: 'i2', target: 'leaf-b' },
      ],
    };

    const positioned = Object.fromEntries(layoutWorkloadMap(map).map(n => [n.id, n]));

    expect(positioned.i1.x).toBeLessThan(positioned.i2.x);
    expect(positioned.i2.x).toBeLessThan(positioned.i3.x);
    expect(positioned['leaf-a'].x).toBeLessThan(positioned['leaf-b'].x);
  });

  it('lays out a chain of any depth, one row per level', () => {
    const ids = ['n0', 'n1', 'n2', 'n3', 'n4', 'n5'];
    const map: WorkloadMap = {
      nodes: ids.map((id, index) => node(id, index === 0 ? 'root' : 'component')),
      edges: ids.slice(1).map((id, index) => ({
        id: `${ids[index]}->${id}`,
        source: ids[index],
        target: id,
      })),
    };

    const positioned = layoutWorkloadMap(map);

    positioned.slice(1).forEach((current, index) => {
      expect(current.y).toBeGreaterThan(positioned[index].y + positioned[index].height);
      expect(current.x + current.width / 2).toBeCloseTo(
        positioned[index].x + positioned[index].width / 2
      );
    });
  });

  it('keeps a wide subtree from overlapping its neighbour', () => {
    const wide = ['p1', 'p2', 'p3', 'p4', 'p5'];
    const map: WorkloadMap = {
      nodes: [
        node('root', 'root'),
        node('left', 'component'),
        node('right', 'component'),
        ...wide.map(id => node(id, 'pod')),
        node('r1', 'instance'),
      ],
      edges: [
        { id: 'root->left', source: 'root', target: 'left' },
        { id: 'root->right', source: 'root', target: 'right' },
        ...wide.map(id => ({ id: `left->${id}`, source: 'left', target: id })),
        { id: 'right->r1', source: 'right', target: 'r1' },
      ],
    };

    const positioned = Object.fromEntries(layoutWorkloadMap(map).map(n => [n.id, n]));
    const leftmostRight = Math.min(positioned.right.x, positioned.r1.x);
    const rightmostLeft = Math.max(...wide.map(id => positioned[id].x + positioned[id].width));

    expect(leftmostRight).toBeGreaterThanOrEqual(rightmostLeft);
    expect(positioned.left.x + positioned.left.width / 2).toBeCloseTo(
      (positioned.p1.x + positioned.p1.width / 2 + positioned.p5.x + positioned.p5.width / 2) / 2
    );
  });

  it('never places a node left of zero', () => {
    const ids = ['a', 'b', 'c'];
    const map: WorkloadMap = {
      nodes: [node('root', 'root'), ...ids.map(id => node(id, 'pod'))],
      edges: ids.map(id => ({ id: `root->${id}`, source: 'root', target: id })),
    };

    expect(layoutWorkloadMap(map).every(n => n.x >= 0 && n.y >= 0)).toBe(true);
  });

  it('does not overlap nodes of one level', () => {
    const ids = ['a', 'b', 'c', 'd'];
    const map: WorkloadMap = {
      nodes: [node('root', 'root'), ...ids.map(id => node(id, 'pod'))],
      edges: ids.map(id => ({ id: `root->${id}`, source: 'root', target: id })),
    };

    const row = layoutWorkloadMap(map)
      .filter(n => ids.includes(n.id))
      .sort((left, right) => left.x - right.x);

    row.slice(1).forEach((current, index) => {
      expect(current.x).toBeGreaterThanOrEqual(row[index].x + row[index].width);
    });
  });
});
