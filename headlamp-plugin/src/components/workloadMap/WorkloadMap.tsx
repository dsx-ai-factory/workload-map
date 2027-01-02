// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import '@xyflow/react/dist/style.css';
import { Icon } from '@iconify/react';
import { Loader, SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import ButtonGroup from '@mui/material/ButtonGroup';
import { green } from '@mui/material/colors';
import FormControlLabel from '@mui/material/FormControlLabel';
import { useTheme } from '@mui/material/styles';
import Switch from '@mui/material/Switch';
import Typography from '@mui/material/Typography';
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
import { useEffect, useMemo, useRef } from 'react';
import { formatSeconds } from '../../hooks/useLoadTimings/useLoadTimings';
import type { UsePodAttributionResult } from '../../hooks/usePodAttribution/usePodAttribution';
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

// Listed only while pods are shown, since no card wears them otherwise.
const POD_LEGEND = [
  { label: 'pod running', phase: 'Running' },
  { label: 'pod pending', phase: 'Pending' },
  { label: 'pod failed', phase: 'Failed' },
] as const;

export interface WorkloadMapProps {
  // Null while the tree is being built, and when it could not be.
  tree: WorkloadTree | null;
  treeError?: string;
  root: WorkloadMapRoot;
  // The pods read for the tree. Absent where the workload has none to list.
  pods?: UsePodAttributionResult;
  showPods?: boolean;
  // Set to offer the pods toggle.
  onShowPodsChange?: (show: boolean) => void;
}

// A live update can move every card out of the view, such as scaling sixteen
// groups down to one. The view is refitted then, and left alone otherwise so a
// zoom the user chose survives an ordinary refresh. The pods are a whole row of
// cards that appears or goes at once, so the view is refitted for them too.
function RefitWhenLost({ nodes }: { nodes: MapFlowNode[] }) {
  const { getNodes, getViewport, fitView } = useReactFlow();
  const width = useStore(state => state.width);
  const height = useStore(state => state.height);
  const hasPods = nodes.some(node => node.data.kind === 'pod' || node.data.kind === 'more');
  const hadPods = useRef(hasPods);

  useEffect(() => {
    if (hadPods.current === hasPods) {
      return;
    }
    hadPods.current = hasPods;
    const frame = requestAnimationFrame(() => fitView(FIT_OPTIONS));
    return () => cancelAnimationFrame(frame);
  }, [hasPods, fitView]);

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

export function WorkloadMap({
  tree,
  treeError,
  root,
  pods,
  showPods = false,
  onShowPodsChange,
}: WorkloadMapProps) {
  const theme = useTheme();
  const touch = useMediaQuery('(pointer: coarse)');

  const { nodes, edges, repeatedComponents } = useMemo(() => {
    if (!tree) {
      return {
        nodes: [] as MapFlowNode[],
        edges: [] as Edge[],
        repeatedComponents: [] as string[],
      };
    }
    const map = buildWorkloadMap(tree, root, {
      attribution: pods?.attribution ?? undefined,
      showPods,
      nodeNames: pods?.nodeNames,
    });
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
          node.data.fullName ?? node.data.label,
          node.data.total === undefined
            ? undefined
            : `${node.data.ready}/${node.data.total} pods ready`,
          node.data.count === undefined ? undefined : `x${node.data.count}`,
          node.data.detail,
        ]
          .filter(Boolean)
          .join(', '),
        data: node.data,
      })),
      edges: map.edges as Edge[],
      repeatedComponents: map.repeatedComponents,
    };
  }, [tree, root, pods?.attribution, pods?.nodeNames, showPods]);

  const noComponents = !!tree && (tree.Children ?? []).length === 0;

  let body;
  if (treeError) {
    body = <Alert severity="warning">The workload structure could not be built: {treeError}</Alert>;
  } else if (!tree) {
    body = <Loader title="Loading structure" />;
  } else {
    body = (
      <>
        {showPods && pods?.error && (
          <Alert severity="warning" sx={{ mb: 1 }}>
            The pods could not be read: {pods.error}
          </Alert>
        )}
        {showPods && pods?.loading && <Loader title="Loading pods" />}
        {showPods && (pods?.warnings.length || pods?.attribution?.Warnings.length) ? (
          <Alert severity="warning" sx={{ mb: 1 }} data-testid="pod-warnings">
            {[...(pods?.warnings ?? []), ...(pods?.attribution?.Warnings ?? [])].map(
              (warning, index) => (
                <div key={`${index}:${warning}`}>{warning}</div>
              )
            )}
          </Alert>
        ) : null}
        {showPods && !!pods?.attribution?.Unattributed.length && (
          <Alert severity="info" sx={{ mb: 1 }} data-testid="unattributed-pods">
            {`${pods.attribution.Unattributed.length} pod(s) matched no component:`}
            {pods.attribution.Unattributed.map(pod => (
              <div key={`${pod.Namespace}/${pod.Name}`}>{`${pod.Name}: ${pod.Reason}`}</div>
            ))}
          </Alert>
        )}
        {showPods && !!pods?.timings && (
          <Typography
            variant="caption"
            color="text.secondary"
            component="div"
            data-testid="pod-timings"
            sx={{ mb: 1 }}
          >
            {`Pods read in ${formatSeconds(
              pods.timings.podsMs + pods.timings.ownersMs + pods.timings.attributeMs
            )}: pod list ${formatSeconds(pods.timings.podsMs)}, owners ${formatSeconds(
              pods.timings.ownersMs
            )} (${pods.timings.requests} requests), attribution ${formatSeconds(
              pods.timings.attributeMs
            )}`}
          </Typography>
        )}
        {showPods && !!pods?.attribution && repeatedComponents.length > 0 && (
          <Alert severity="info" sx={{ mb: 1 }} data-testid="repeated-components">
            {`Pods are not shown for ${repeatedComponents.join(
              ', '
            )}, which appears under several parents or has instances that share a key. Pods are told apart by component and instance key only, so the same pods would show under each. They still count toward the components above.`}
          </Alert>
        )}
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
                {showPods &&
                  POD_LEGEND.map(entry => (
                    <Box key={entry.label} sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                      <Box
                        component="span"
                        data-testid={`legend-swatch-${entry.label.replace(' ', '-')}`}
                        sx={{
                          width: 10,
                          height: 10,
                          borderRadius: 0.5,
                          backgroundColor: accentColor(theme, 'pod', entry.phase),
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

  const podCount = pods?.attribution
    ? pods.attribution.Pods.length + pods.attribution.Unattributed.length
    : undefined;
  return (
    <SectionBox
      title="Workload Tree"
      headerProps={{
        actions: onShowPodsChange
          ? [
              <FormControlLabel
                key="pods"
                label={showPods && podCount !== undefined ? `Pods (${podCount})` : 'Pods'}
                control={
                  <Switch
                    // The theme's success colour is a pale tint in the dark themes,
                    // so the switch names its own green.
                    sx={{
                      '& .MuiSwitch-switchBase.Mui-checked': { color: green[500] },
                      '& .MuiSwitch-switchBase.Mui-checked + .MuiSwitch-track': {
                        backgroundColor: green[500],
                        opacity: 0.6,
                      },
                    }}
                    checked={showPods}
                    onChange={event => onShowPodsChange(event.target.checked)}
                  />
                }
              />,
            ]
          : undefined,
      }}
    >
      {body}
    </SectionBox>
  );
}
