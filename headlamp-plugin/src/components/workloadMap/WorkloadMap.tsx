// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import '@xyflow/react/dist/style.css';
import { Loader, SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import { useTheme } from '@mui/material/styles';
import { Background, Controls, type Edge, Panel, ReactFlow } from '@xyflow/react';
import { useMemo } from 'react';
import type { WorkloadTree } from '../../lib/karta/karta.types';
import {
  buildWorkloadMap,
  type WorkloadMapPods,
  type WorkloadMapRoot,
} from '../../lib/karta/workloadMap';
import { layoutWorkloadMap } from '../../lib/karta/workloadMapLayout';
import { accentColor, type MapFlowNode, MapNode } from './MapNode';

const MAP_HEIGHT = 480;

// Defined once: a new object each render makes the renderer rebuild every node.
const NODE_TYPES = { workloadMap: MapNode };

const LEGEND = [
  { label: 'workload', kind: 'root' },
  { label: 'component', kind: 'component' },
  { label: 'instance', kind: 'instance' },
  { label: 'pod running', kind: 'pod', podPhase: 'Running' },
  { label: 'pod pending', kind: 'pod', podPhase: 'Pending' },
  { label: 'pod failed', kind: 'pod', podPhase: 'Failed' },
] as const;

export interface WorkloadMapProps {
  // Null while the tree is being built, and when it could not be.
  tree: WorkloadTree | null;
  treeError?: string;
  root: WorkloadMapRoot;
  pods?: WorkloadMapPods;
}

export function WorkloadMap({ tree, treeError, root, pods }: WorkloadMapProps) {
  const theme = useTheme();

  const { nodes, edges } = useMemo(() => {
    if (!tree) {
      return { nodes: [] as MapFlowNode[], edges: [] as Edge[] };
    }
    const map = buildWorkloadMap(tree, root, pods);
    const positions = new Map(layoutWorkloadMap(map).map(position => [position.id, position]));
    return {
      nodes: map.nodes.map<MapFlowNode>(node => ({
        id: node.id,
        type: 'workloadMap',
        position: { x: positions.get(node.id)?.x ?? 0, y: positions.get(node.id)?.y ?? 0 },
        data: { ...node.data },
      })),
      edges: map.edges.map<Edge>(edge => ({ ...edge })),
    };
  }, [tree, root, pods]);

  const hasPods = nodes.some(node => node.data.kind === 'pod');

  let body;
  if (treeError) {
    body = <Alert severity="warning">The workload structure could not be built: {treeError}</Alert>;
  } else if (!tree) {
    body = <Loader title="Loading structure" />;
  } else {
    body = (
      <Box sx={{ height: MAP_HEIGHT }} data-testid="workload-map">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          colorMode={theme.palette.mode}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          fitView
          minZoom={0.2}
        >
          <Background />
          <Controls showInteractive={false} />
          <Panel position="bottom-left">
            <Box
              data-testid="map-legend"
              sx={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: 1.5,
                px: 1.5,
                py: 0.75,
                borderRadius: 1,
                border: 1,
                borderColor: 'divider',
                backgroundColor: theme.palette.background.paper,
                fontSize: 12,
              }}
            >
              {LEGEND.filter(entry => entry.kind !== 'pod' || hasPods).map(entry => (
                <Box key={entry.label} sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                  <Box
                    component="span"
                    sx={{
                      width: 10,
                      height: 10,
                      borderRadius: 0.5,
                      backgroundColor: accentColor(
                        theme,
                        entry.kind,
                        'podPhase' in entry ? entry.podPhase : undefined
                      ),
                    }}
                  />
                  {entry.label}
                </Box>
              ))}
            </Box>
          </Panel>
        </ReactFlow>
      </Box>
    );
  }

  return <SectionBox title="Workload Tree">{body}</SectionBox>;
}
