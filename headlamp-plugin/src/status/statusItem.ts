// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// The hue of a phase chip. StatusLabel has only four buckets, too few to tell
// nine phases apart, so a phase names its own hue and the chip resolves it
// against the theme.
export type PhaseColor =
  | 'red'
  | 'orange'
  | 'amber'
  | 'cyan'
  | 'deepPurple'
  | 'indigo'
  | 'green'
  | 'blueGrey'
  | 'grey';

// The Karta definition a status was read through.
export interface DefinitionRef {
  cluster: string;
  name: string;
}

// StatusLabel understands only these four buckets, the same ones Headlamp's
// own workload views use. They also decide which items carry the alert icon.
export interface StatusItem {
  label: string;
  status: 'success' | 'warning' | 'error' | '';
  tooltip?: string;
  // Shown as bare text, without the coloured pill, for a value that is not a
  // verdict.
  plain?: boolean;
  // Set for a normalized phase, which is drawn as a chip of this hue and not
  // as a StatusLabel.
  color?: PhaseColor;
  // The Karta resource to link to, for a status the definition could not map.
  definition?: DefinitionRef;
}
