// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import type { WorkloadMap, WorkloadMapNodeData } from './workloadMap';

export interface NodeSize {
  width: number;
  height: number;
}

// A pod card is narrower than the others: up to eight sit side by side under one
// instance, and the full name is in its tooltip.
const WIDTHS = { root: 250, component: 230, instance: 230, pod: 170, more: 120 } as const;
const HEIGHTS = { root: 88, component: 60, instance: 60, pod: 60, more: 60 } as const;

// The row of pod counts a card carries once pods are attributed.
const COUNTS_LINE_HEIGHT = 28;

// The size of a card, which the layout reserves and the card draws to. A card
// is taller when it carries a line of pod counts.
export function nodeSize(data: WorkloadMapNodeData): NodeSize {
  const countsLine = data.total !== undefined;
  return {
    width: WIDTHS[data.kind],
    height: HEIGHTS[data.kind] + (countsLine ? COUNTS_LINE_HEIGHT : 0),
  };
}

const NODE_SEPARATION = 24;
const RANK_SEPARATION = 56;

export interface PositionedNode {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

// Top-left positions for the nodes of the map, one row per level of the tree.
// The map is a tree, so each node gets a span as wide as the widest of its own
// card and its children side by side, the children are placed left to right in
// the order the edges list them, and the parent is centred over its first and
// last child. A layered graph library would also place this tree, but it
// reorders siblings to cut crossings, and a tree has none: the order of the
// definition is worth more than any tidier arrangement.
export function layoutWorkloadMap(map: Pick<WorkloadMap, 'nodes' | 'edges'>): PositionedNode[] {
  const sizes = new Map(map.nodes.map(node => [node.id, nodeSize(node.data)]));
  const children = new Map<string, string[]>();
  const childIds = new Set<string>();
  map.edges.forEach(edge => {
    const siblings = children.get(edge.source);
    if (siblings) {
      siblings.push(edge.target);
    } else {
      children.set(edge.source, [edge.target]);
    }
    childIds.add(edge.target);
  });
  const roots = map.nodes.filter(node => !childIds.has(node.id)).map(node => node.id);

  const spans = new Map<string, number>();
  const kidsWidths = new Map<string, number>();
  const rowHeights: number[] = [];
  const measure = (id: string, depth: number): number => {
    const { width, height } = sizes.get(id)!;
    rowHeights[depth] = Math.max(rowHeights[depth] ?? 0, height);
    const kids = children.get(id) ?? [];
    const kidsWidth = kids.reduce(
      (sum, kid, index) => sum + measure(kid, depth + 1) + (index > 0 ? NODE_SEPARATION : 0),
      0
    );
    kidsWidths.set(id, kidsWidth);
    spans.set(id, Math.max(width, kidsWidth));
    return spans.get(id)!;
  };
  roots.forEach(root => measure(root, 0));

  const rowTops = rowHeights.map((_, depth) =>
    rowHeights.slice(0, depth).reduce((sum, height) => sum + height + RANK_SEPARATION, 0)
  );

  const positioned = new Map<string, PositionedNode>();
  // Places the subtree of a node inside the span that starts at left and
  // returns where its card is centred, so the parent can sit over its children.
  const place = (id: string, left: number, depth: number): number => {
    const { width, height } = sizes.get(id)!;
    const kids = children.get(id) ?? [];
    const kidsWidth = kidsWidths.get(id)!;

    let centre = left + spans.get(id)! / 2;
    if (kids.length > 0) {
      let cursor = left + (spans.get(id)! - kidsWidth) / 2;
      const centres = kids.map(kid => {
        const kidCentre = place(kid, cursor, depth + 1);
        cursor += spans.get(kid)! + NODE_SEPARATION;
        return kidCentre;
      });
      centre = (centres[0] + centres[centres.length - 1]) / 2;
    }
    positioned.set(id, { id, x: centre - width / 2, y: rowTops[depth], width, height });
    return centre;
  };

  let cursor = 0;
  roots.forEach(root => {
    place(root, cursor, 0);
    cursor += spans.get(root)! + NODE_SEPARATION;
  });

  return map.nodes.map(node => positioned.get(node.id)!);
}
