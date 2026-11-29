// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import type { CSSProperties, ReactNode } from 'react';
import { useState } from 'react';

export interface InfoTooltipProps {
  tooltip: string;
  style?: CSSProperties;
  children: ReactNode;
}

// Visible content explained by a tooltip that the keyboard can reach. A tooltip
// on an element that cannot take focus never opens from the keyboard. The
// visible text names the element and the tooltip is its description. Box is
// used because the lint rule on tab stops reads DOM elements only, and a role
// would claim an interaction the element does not have.
export function InfoTooltip({ tooltip, style, children }: InfoTooltipProps) {
  return (
    <Tooltip title={tooltip} describeChild>
      <Box component="span" tabIndex={0} style={style}>
        {children}
      </Box>
    </Tooltip>
  );
}

// A muted info icon standing where a value would be. A button, because an icon
// has no visible text to name it, and a click or tap shows the tooltip for
// devices without hover.
export function InfoNote({ label, tooltip }: { label: string; tooltip: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip
      title={tooltip}
      describeChild
      open={open}
      onOpen={() => setOpen(true)}
      onClose={() => setOpen(false)}
    >
      <IconButton
        size="small"
        aria-label={label}
        onClick={() => setOpen(previous => !previous)}
        sx={{ opacity: 0.6 }}
      >
        <Icon aria-hidden icon="mdi:information-outline" width="1.1rem" height="1.1rem" />
      </IconButton>
    </Tooltip>
  );
}

// Announced as a status, with the reason it is waiting as its hover text.
export function LoadingDots({ reason }: { reason: string }) {
  return (
    <span role="status" aria-label="loading" title={reason}>
      ...
    </span>
  );
}
