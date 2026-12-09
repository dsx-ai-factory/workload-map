// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import Chip from '@mui/material/Chip';
import {
  amber,
  blueGrey,
  cyan,
  deepPurple,
  green,
  grey,
  indigo,
  orange,
  red,
  yellow,
} from '@mui/material/colors';
import { alpha, darken, useTheme } from '@mui/material/styles';
import type { ReactElement } from 'react';
import type { PhaseColor } from '../../../status/statusItem';

// Typed against PhaseColor, so a hue added to a phase cannot be missed here.
const HUES: Record<PhaseColor, Record<number, string>> = {
  red,
  orange,
  amber,
  cyan,
  deepPurple,
  indigo,
  green,
  blueGrey,
  grey,
};

// The border of a chip on a light theme is a UI boundary, which wants 3:1
// against the page. Shade 700 gives that for every hue but two. Orange needs
// shade 900. No amber shade reaches it, and shade 900 is already orange, so
// amber is a darkened mustard, which stays well clear of orange and of the
// other hues.
const LIGHT_BORDER: Partial<Record<PhaseColor, string>> = {
  orange: orange[900],
  amber: darken(yellow[500], 0.4),
};

// On a dark theme orange 300 and amber 300 are only about 30 apart, so orange
// takes the deeper shade 500, which is 100 from amber and clear of the rest.
const DARK_BORDER: Partial<Record<PhaseColor, string>> = {
  orange: orange[500],
};

export interface PhaseChipProps {
  label: string;
  color: PhaseColor;
  icon?: ReactElement;
}

// A pill outlined and tinted in the hue of its phase. The text stays in the
// theme's own text colour: amber and orange are too light to read as text on a
// light theme, and no shade of them passes AA, so the hue sets phases apart and
// never has to carry the words. The border is the hue, kept at 3:1 on the page.
export function PhaseChip({ label, color, icon }: PhaseChipProps) {
  const dark = useTheme().palette.mode === 'dark';
  const hue = dark
    ? DARK_BORDER[color] ?? HUES[color][300]
    : LIGHT_BORDER[color] ?? HUES[color][700];
  return (
    <Chip
      size="small"
      variant="outlined"
      label={label}
      icon={icon}
      data-phase={label}
      sx={{
        color: 'text.primary',
        borderColor: hue,
        backgroundColor: alpha(hue, 0.16),
        fontWeight: 500,
        '& .MuiChip-icon': { color: hue },
      }}
    />
  );
}
