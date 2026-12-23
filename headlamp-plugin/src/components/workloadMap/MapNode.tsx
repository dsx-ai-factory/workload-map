// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import Box from '@mui/material/Box';
import { deepPurple, teal } from '@mui/material/colors';
import { alpha, type Theme, useTheme } from '@mui/material/styles';
import Typography from '@mui/material/Typography';
import { Handle, type Node, type NodeProps, Position } from '@xyflow/react';
import { phaseColor, readyCountToKartaPhase, statusItems } from '../../status/phases';
import type { WorkloadMapNodeData, WorkloadMapNodeKind } from '../../workloadMap/workloadMap';
import { nodeSize } from '../../workloadMap/workloadMapLayout';
import { PhaseChip } from '../dataTable/cells/PhaseChip';
import { StatusCell } from '../dataTable/cells/StatusCell';

export type MapFlowNode = Node<WorkloadMapNodeData & Record<string, unknown>, 'workloadMap'>;

// The bar on the left of a card says what it is. The kinds of card are not
// verdicts, and the theme has no colour for them: Headlamp sets its secondary
// colour to a near-black neutral in the dark themes, which vanishes on a dark
// card. They take colours that read on both light and dark cards.
//
// A pod's bar is the colour of its phase, so a pod that is not running stands
// out among its siblings.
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
        // Not the green of an instance bar, or a running pod would read as one.
        case 'Running':
          return teal[theme.palette.mode === 'dark' ? 300 : 600];
        case 'Pending':
          return theme.palette.warning.main;
        case 'Failed':
          return theme.palette.error.main;
        case 'Succeeded':
          return theme.palette.info.main;
        default:
          return theme.palette.text.disabled;
      }
    case 'more':
      // Tinted when the pods it folds away are not all running.
      return podPhase && podPhase !== 'Running'
        ? accentColor(theme, 'pod', podPhase)
        : theme.palette.divider;
  }
}

// The handles only anchor the edges: the map is read-only, so they are hidden
// and cannot start a connection.
const HANDLE_STYLE = { opacity: 0, pointerEvents: 'none' } as const;

export function MapNode({ data }: NodeProps<MapFlowNode>) {
  const theme = useTheme();
  const { width, height } = nodeSize(data);
  const accent = accentColor(theme, data.kind, data.podPhase);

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
        borderStyle: data.kind === 'more' ? 'dashed' : 'solid',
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
        <Typography variant="body2" fontWeight={600} noWrap title={data.fullName ?? data.label}>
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
      {/* Kept when there is nothing to say, so the cards line up whether or not
          their definition names a kind. */}
      {data.kind !== 'more' && (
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
      {data.total !== undefined && data.ready !== undefined && (
        // The pods as ready/total, in the colour of the phase the count amounts
        // to, so it reads like the status chips.
        <Box sx={{ mt: 0.5 }} data-testid="map-node-pods">
          <PhaseChip
            label={`${data.ready}/${data.total} pods`}
            color={phaseColor(
              readyCountToKartaPhase(data.ready, data.total, data.finished, data.pending)
            )}
          />
        </Box>
      )}
      {data.kind === 'root' && data.phases && (
        <Box sx={{ mt: 0.5 }}>
          <StatusCell items={statusItems(data.phases, data.statusError)} />
        </Box>
      )}
      <Handle type="source" position={Position.Bottom} isConnectable={false} style={HANDLE_STYLE} />
    </Box>
  );
}
