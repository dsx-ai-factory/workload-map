// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { createTheme, getContrastRatio } from '@mui/material/styles';
import { describe, expect, it } from 'vitest';
import type { WorkloadMapNodeKind } from '../../workloadMap/workloadMap';
import { accentColor } from './MapNode';

// Headlamp builds its palette with its own secondary colour, a near-black
// neutral in the dark themes and a pale one in the light themes.
const themes = {
  dark: createTheme({
    palette: { mode: 'dark', background: { paper: '#1f1f1f' }, secondary: { main: '#1b1a19' } },
  }),
  light: createTheme({
    palette: { mode: 'light', background: { paper: '#ffffff' }, secondary: { main: '#eaeaea' } },
  }),
};

const KINDS: WorkloadMapNodeKind[] = ['root', 'component', 'instance'];

describe('accentColor', () => {
  describe.each(Object.entries(themes))('in the %s theme', (_mode, theme) => {
    it.each(KINDS)('stands out from the card for %s', kind => {
      expect(
        getContrastRatio(accentColor(theme, kind), theme.palette.background.paper)
      ).toBeGreaterThanOrEqual(3);
    });

    it('does not take the secondary colour of the theme', () => {
      (['root', 'component', 'instance'] as const).forEach(kind => {
        expect(accentColor(theme, kind)).not.toBe(theme.palette.secondary.main);
      });
    });

    it('tells the three kinds of card apart', () => {
      const colours = (['root', 'component', 'instance'] as const).map(kind =>
        accentColor(theme, kind)
      );
      expect(new Set(colours).size).toBe(3);
    });
  });
});
