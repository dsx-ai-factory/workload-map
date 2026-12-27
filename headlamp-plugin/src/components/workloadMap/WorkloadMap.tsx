// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import '@xyflow/react/dist/style.css';
import { Icon } from '@iconify/react';
import { Loader, SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import ButtonGroup from '@mui/material/ButtonGroup';
import { useTheme } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';
import {
  Background,
  Controls,
  type Edge,
  Panel,
  ReactFlow,
  useReactFlow,
  useStore,
} from '@xyflow/react';
import { useEffect, useMemo } from 'react';
import type { WorkloadTree } from '../../lib/karta/karta.types';
import { buildWorkloadMap, type WorkloadMapRoot } from '../../workloadMap/workloadMap';
import { layoutWorkloadMap } from '../../workloadMap/workloadMapLayout';
import { accentColor, type MapFlowNode, MapNode } from './MapNode';

const MAP_HEIGHT = 480;
const FIT_OPTIONS = { padding: 0.15, maxZoom: 1 };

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

// A live update can move every card out of the view, such as scaling sixteen
// groups down to one. The view is refitted then, and left alone otherwise so a
// zoom the user chose survives an ordinary refresh.
function RefitWhenLost({ nodes }: { nodes: MapFlowNode[] }) {
  const { getNodes, getViewport, fitView } = useReactFlow();
  const width = useStore(state => state.width);
  const height = useStore(state => state.height);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const { x, y, zoom } = getViewport();
      const anyVisible = getNodes().some(node => {
        const left = node.position.x * zoom + x;
        const top = node.position.y * zoom + y;
        const right = left + (node.measured?.width ?? 0) * zoom;
        const bottom = top + (node.measured?.height ?? 0) * zoom;
        return right > 0 && left < width && bottom > 0 && top < height;
      });
      if (!anyVisible) {
        fitView(FIT_OPTIONS);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [nodes, width, height, getNodes, getViewport, fitView]);

  return null;
}

// A touch screen has no keyboard and the swipe is the page's, so the sides of a
// map wider than the view are reached with these.
function PanButtons() {
  const { getViewport, setViewport } = useReactFlow();
  const width = useStore(state => state.width);

  const pan = (direction: 1 | -1) => {
    const { x, y, zoom } = getViewport();
    setViewport({ x: x + (direction * width) / 2, y, zoom }, { duration: 200 });
  };

  return (
    <Panel position="top-right">
      <ButtonGroup size="small" variant="outlined" sx={{ backgroundColor: 'background.paper' }}>
        <Button aria-label="Pan left" onClick={() => pan(1)}>
          <Icon aria-hidden icon="mdi:chevron-left" width="1.5rem" height="1.5rem" />
        </Button>
        <Button aria-label="Pan right" onClick={() => pan(-1)}>
          <Icon aria-hidden icon="mdi:chevron-right" width="1.5rem" height="1.5rem" />
        </Button>
      </ButtonGroup>
    </Panel>
  );
}

export function WorkloadMap({ tree, treeError, root }: WorkloadMapProps) {
  const theme = useTheme();
  const touch = useMediaQuery('(pointer: coarse)');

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
            // On a touch screen the map does not take the swipe: it scrolls the
            // page, and the buttons zoom and refit the map.
            '@media (pointer: coarse)': {
              '& .react-flow__pane': { touchAction: 'pan-y !important' },
            },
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
            fitViewOptions={FIT_OPTIONS}
            panOnDrag={!touch}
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
          >
            <RefitWhenLost nodes={nodes} />
            {touch && <PanButtons />}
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
