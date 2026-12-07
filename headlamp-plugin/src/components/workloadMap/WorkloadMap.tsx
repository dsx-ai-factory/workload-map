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
import { buildWorkloadMap, type WorkloadMapRoot } from '../../lib/karta/workloadMap';
import { layoutWorkloadMap } from '../../lib/karta/workloadMapLayout';
import { accentColor, type MapFlowNode, MapNode } from './MapNode';

const MAP_HEIGHT = 480;

// Defined once: a new object each render makes the renderer rebuild every node.
const NODE_TYPES = { workloadMap: MapNode };

const LEGEND = [
  { label: 'workload', kind: 'root' },
  { label: 'component', kind: 'component' },
  { label: 'instance', kind: 'instance' },
] as const;

export interface WorkloadMapProps {
  // Null while the tree is being built, and when it could not be.
  tree: WorkloadTree | null;
  treeError?: string;
  root: WorkloadMapRoot;
}

export function WorkloadMap({ tree, treeError, root }: WorkloadMapProps) {
  const theme = useTheme();

  const { nodes, edges } = useMemo(() => {
    if (!tree) {
      return { nodes: [] as MapFlowNode[], edges: [] as Edge[] };
    }
    const map = buildWorkloadMap(tree, root);
    const positions = layoutWorkloadMap(map);
    return {
      // Nodes come back in order. The wrapper of a node is what takes focus, so it
      // carries the name a screen reader reads out.
      nodes: map.nodes.map<MapFlowNode>((node, index) => ({
        id: node.id,
        type: 'workloadMap',
        position: { x: positions[index].x, y: positions[index].y },
        ariaLabel: [
          node.data.kind,
          node.data.label,
          node.data.count === undefined ? undefined : `x${node.data.count}`,
          node.data.detail,
          node.data.resources,
        ]
          .filter(Boolean)
          .join(', '),
        data: node.data,
      })),
      edges: map.edges as Edge[],
    };
  }, [tree, root]);

  const noComponents = !!tree && (tree.Children ?? []).length === 0;

  let body;
  if (treeError) {
    body = <Alert severity="warning">The workload structure could not be built: {treeError}</Alert>;
  } else if (!tree) {
    body = <Loader title="Loading structure" />;
  } else {
    body = (
      <>
        {noComponents && (
          <Alert severity="info" sx={{ mb: 1 }}>
            This definition declares no components.
          </Alert>
        )}
        <Box
          data-testid="workload-map"
          sx={{
            height: MAP_HEIGHT,
            // A vertical swipe that starts on the map scrolls the page; a
            // horizontal one still pans the map.
            '@media (pointer: coarse)': { '& .react-flow__pane': { touchAction: 'pan-y' } },
          }}
        >
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            colorMode={theme.palette.mode}
            nodesDraggable={false}
            nodesConnectable={false}
            elementsSelectable={false}
            fitView
            fitViewOptions={{ padding: 0.15, maxZoom: 1 }}
            minZoom={0.2}
            aria-label="Workload structure map"
            ariaLabelConfig={{
              'node.a11yDescription.default':
                'Read-only workload structure. Use Tab to move between cards.',
              'node.a11yDescription.keyboardDisabled': '',
            }}
            // The map sits in a scrolling page: the wheel scrolls the page, and the
            // buttons and pinch zoom the map.
            zoomOnScroll={false}
            zoomActivationKeyCode={['Meta', 'Control']}
            preventScrolling={false}
            // A workload with many instances has more cards than fit the view.
            onlyRenderVisibleElements
          >
            <Background />
            <Controls position="bottom-right" showInteractive={false} />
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
                {LEGEND.map(entry => (
                  <Box key={entry.label} sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                    <Box
                      component="span"
                      data-testid={`legend-swatch-${entry.kind}`}
                      sx={{
                        width: 10,
                        height: 10,
                        borderRadius: 0.5,
                        backgroundColor: accentColor(theme, entry.kind),
                      }}
                    />
                    {entry.label}
                  </Box>
                ))}
              </Box>
            </Panel>
          </ReactFlow>
        </Box>
      </>
    );
  }

  return <SectionBox title="Workload Tree">{body}</SectionBox>;
}
