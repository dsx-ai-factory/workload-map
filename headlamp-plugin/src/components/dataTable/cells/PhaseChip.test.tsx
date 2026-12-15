// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { createTheme, ThemeProvider } from '@mui/material/styles';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { KARTA_PHASES, phaseItems } from '../../../status/phases';
import { PhaseChip } from './PhaseChip';

type Mode = 'light' | 'dark';
type Rgba = [number, number, number, number];

const PAPER: Record<Mode, Rgba> = { light: [255, 255, 255, 1], dark: [18, 18, 18, 1] };

function parse(color: string): Rgba {
  const [r, g, b, a = 1] = color.match(/[\d.]+/g)!.map(Number);
  return [r, g, b, a];
}

function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3];
  return [0, 1, 2].map(i => top[i] * a + bottom[i] * (1 - a)).concat(1) as Rgba;
}

function luminance([r, g, b]: Rgba): number {
  const [lr, lg, lb] = [r, g, b].map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}

function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function chips(mode: Mode) {
  return phaseItems(KARTA_PHASES).map(({ label, color }) => {
    const { container, unmount } = render(
      <ThemeProvider theme={createTheme({ palette: { mode } })}>
        <PhaseChip label={label} color={color!} />
      </ThemeProvider>
    );
    const style = getComputedStyle(container.querySelector(`[data-phase="${label}"]`)!);
    const result = {
      label,
      text: parse(style.color),
      fill: parse(style.backgroundColor),
      border: style.borderColor,
    };
    unmount();
    return result;
  });
}

describe('PhaseChip', () => {
  it.each(['light', 'dark'] as const)(
    'gives each of the nine phases its own look on a %s theme',
    mode => {
      const looks = chips(mode).map(chip => `${chip.border}|${chip.fill.join(',')}`);
      expect(new Set(looks).size).toBe(9);
    }
  );

  // Amber and orange have no shade that reads as text on white, so the text
  // stays in the theme's colour and the hue sits in the fill and the border.
  it.each(['light', 'dark'] as const)('keeps every label at AA contrast on a %s theme', mode => {
    for (const { label, text, fill } of chips(mode)) {
      const background = over(fill, PAPER[mode]);
      expect(contrast(over(text, background), background), label).toBeGreaterThanOrEqual(4.5);
    }
  });

  // A boundary of a UI component wants 3:1 against the page it sits on.
  it.each(['light', 'dark'] as const)(
    'keeps every border at 3:1 on the page on a %s theme',
    mode => {
      for (const { label, border } of chips(mode)) {
        expect(contrast(parse(border), PAPER[mode]), label).toBeGreaterThanOrEqual(3);
      }
    }
  );

  // Orange and amber are the two hues that needed their own border shade, and
  // sit next to each other on the colour wheel. A pair this far apart still
  // reads as two colours.
  it.each(['light', 'dark'] as const)(
    'keeps the orange and amber borders apart on a %s theme',
    mode => {
      const border = (label: string) =>
        parse(chips(mode).find(chip => chip.label === label)!.border);
      const [a, b] = [border('Degraded'), border('Suspending')];
      const distance = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

      expect(distance).toBeGreaterThanOrEqual(60);
    }
  );

  it('uses a different border on a dark theme than on a light one, for every phase', () => {
    const light = chips('light').map(chip => chip.border);
    const dark = chips('dark').map(chip => chip.border);
    light.forEach((border, index) => expect(border).not.toBe(dark[index]));
  });

  it('carries its label as text, and the alert icon it is given', () => {
    const { getByText, getByTestId } = render(
      <PhaseChip label="Failed" color="red" icon={<i data-testid="alert" />} />
    );
    expect(getByText('Failed')).toBeTruthy();
    expect(getByTestId('alert')).toBeTruthy();
  });
});
