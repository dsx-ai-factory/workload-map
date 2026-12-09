// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Icon } from '@iconify/react';
import { StatusLabel } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Stack from '@mui/material/Stack';
import type { StatusItem } from '../../../status/statusItem';
import { DefinitionNameLink } from '../../definitionName/DefinitionNameLink';
import { visuallyHidden } from '../../visuallyHidden/visuallyHidden';
import { InfoTooltip } from './InfoTooltip';
import { PhaseChip } from './PhaseChip';

export interface StatusCellProps {
  items: StatusItem[];
}

// A pill per item in the given order, each explained by its tooltip when it
// has one. A phase is a chip of its own hue. An item that names its definition
// is followed by a link to it, kept outside the tooltip so the keyboard can
// reach it.
export function StatusCell({ items }: StatusCellProps) {
  return (
    <Stack direction="row" spacing={1} flexWrap="wrap" alignItems="center">
      {items.map(({ label, status, tooltip, plain, color, definition }) => {
        const alert = (status === 'warning' || status === 'error') && (
          <Icon aria-hidden icon="mdi:alert-outline" width="1.2rem" height="1.2rem" />
        );
        let pill;
        if (plain) {
          pill = <span key={label}>{label}</span>;
        } else if (color) {
          pill = <PhaseChip key={label} label={label} color={color} icon={alert || undefined} />;
        } else {
          pill = (
            <StatusLabel key={label} status={status}>
              {alert}
              {label}
            </StatusLabel>
          );
        }
        const explained = tooltip ? (
          <InfoTooltip key={label} label={label} tooltip={tooltip}>
            {pill}
          </InfoTooltip>
        ) : (
          pill
        );
        return definition ? (
          <Stack key={label} direction="row" spacing={0.5} alignItems="center">
            {explained}
            <span>
              <span style={visuallyHidden}>Definition: </span>
              <DefinitionNameLink cluster={definition.cluster} name={definition.name} />
            </span>
          </Stack>
        ) : (
          explained
        );
      })}
    </Stack>
  );
}
