// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Icon } from '@iconify/react';
import Tooltip from '@mui/material/Tooltip';
import type { CSSProperties, ReactNode } from 'react';

export interface InfoTooltipProps {
  label: string;
  tooltip: string;
  style?: CSSProperties;
  children: ReactNode;
}

// Content explained by a tooltip that the keyboard can reach. A tooltip on an
// element that cannot take focus never opens from the keyboard, and the lint
// rules accept a tab stop only on an interactive role, so the button role is
// the one that works here although the element does nothing when activated.
export function InfoTooltip({ label, tooltip, style, children }: InfoTooltipProps) {
  return (
    <Tooltip title={tooltip}>
      <span role="button" tabIndex={0} aria-label={`${label}: ${tooltip}`} style={style}>
        {children}
      </span>
    </Tooltip>
  );
}

// A muted info icon standing where a value would be.
export function InfoNote({ label, tooltip }: Pick<InfoTooltipProps, 'label' | 'tooltip'>) {
  return (
    <InfoTooltip
      label={label}
      tooltip={tooltip}
      style={{ opacity: 0.6, display: 'inline-flex', alignItems: 'center' }}
    >
      <Icon aria-hidden icon="mdi:information-outline" width="1.1rem" height="1.1rem" />
    </InfoTooltip>
  );
}

// Announced as a status, with the reason it is waiting as its hover text.
export function LoadingDots({ reason }: { reason: string }) {
  return (
    <span role="status" aria-label="loading" title={reason}>
      …
    </span>
  );
}
