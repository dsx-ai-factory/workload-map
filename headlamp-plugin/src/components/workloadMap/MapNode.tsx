// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import Box from '@mui/material/Box';
import { deepPurple } from '@mui/material/colors';
import { alpha, type Theme, useTheme } from '@mui/material/styles';
import Typography from '@mui/material/Typography';
import { Handle, type Node, type NodeProps, Position } from '@xyflow/react';
import { statusItems } from '../../lib/karta/phases';
import type { WorkloadMapNodeData, WorkloadMapNodeKind } from '../../lib/karta/workloadMap';
import { nodeSize } from '../../lib/karta/workloadMapLayout';
import { StatusCell } from '../dataTable/cells/StatusCell';

export type MapFlowNode = Node<WorkloadMapNodeData & Record<string, unknown>, 'workloadMap'>;

// The bar on the left of a card says what it is, and for a pod how it is doing.
// A pod's colours are the theme's own verdict colours. The three kinds of card
// are not verdicts, and the theme has no colour for them: Headlamp sets its
// secondary colour to a near-black neutral in the dark themes, which vanishes
// on a dark card. They take colours that read on both light and dark cards.
export function accentColor(theme: Theme, kind: WorkloadMapNodeKind, podPhase?: string): string {
  switch (kind) {
    case 'root':
      return theme.palette.info.main;
    case 'component':
      return deepPurple[theme.palette.mode === 'dark' ? 200 : 500];
    case 'instance':
      return theme.palette.success.main;
    case 'pod':
      switch (podPhase) {
        case 'Running':
        case 'Succeeded':
          return theme.palette.success.main;
        case 'Pending':
          return theme.palette.warning.main;
        case 'Failed':
          return theme.palette.error.main;
        default:
          return theme.palette.text.disabled;
      }
    default:
      return theme.palette.divider;
  }
}

// The handles only anchor the edges: the map is read-only, so they are hidden
// and cannot start a connection.
const HANDLE_STYLE = { opacity: 0, pointerEvents: 'none' } as const;

export function MapNode({ data }: NodeProps<MapFlowNode>) {
  const theme = useTheme();
  const { width, height } = nodeSize(data);
  const accent = accentColor(theme, data.kind, data.podPhase);
  const summary = data.kind === 'morePods';

  return (
    <Box
      data-testid={`map-node-${data.kind}`}
      sx={{
        width,
        height,
        boxSizing: 'border-box',
        px: 1.25,
        py: 0.75,
        borderRadius: 0.5,
        border: 1,
        borderColor: theme.palette.divider,
        borderLeftWidth: 4,
        borderLeftColor: accent,
        borderStyle: summary ? 'dashed' : 'solid',
        backgroundColor: theme.palette.background.paper,
        color: theme.palette.text.primary,
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
      }}
    >
      <Handle type="target" position={Position.Top} isConnectable={false} style={HANDLE_STYLE} />
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
        <Typography variant="body2" fontWeight={600} noWrap title={data.label}>
          {data.label}
        </Typography>
        {data.count !== undefined && (
          <Box
            component="span"
            data-testid="map-node-count"
            sx={{
              flexShrink: 0,
              px: 0.75,
              borderRadius: 1,
              fontSize: 11,
              fontWeight: 600,
              color: accent,
              backgroundColor: alpha(accent, 0.15),
            }}
          >
            {`x${data.count}`}
          </Box>
        )}
      </Box>
      {!summary && (
        // Kept when there is nothing to say, so the cards line up whether or
        // not their definition names a kind.
        <Typography
          variant="caption"
          color="text.secondary"
          component="div"
          noWrap
          data-testid="map-node-detail"
        >
          {data.detail ?? '\u00a0'}
        </Typography>
      )}
      {data.kind === 'root' && data.phases && (
        <Box sx={{ mt: 0.5 }}>
          <StatusCell items={statusItems(data.phases, data.statusError)} />
        </Box>
      )}
      {data.resources && (
        <Typography
          variant="caption"
          component="div"
          noWrap
          sx={{ mt: 0.5, pt: 0.5, borderTop: 1, borderColor: 'divider', borderTopStyle: 'dashed' }}
        >
          {data.resources}
        </Typography>
      )}
      <Handle type="source" position={Position.Bottom} isConnectable={false} style={HANDLE_STYLE} />
    </Box>
  );
}
