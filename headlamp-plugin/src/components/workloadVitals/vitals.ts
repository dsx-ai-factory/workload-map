// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import type { PodAttribution } from '../../lib/karta/karta.types';
import { hasEnded, isRunning, isSuspended } from '../../status/phases';

// Shown in place of a figure that cannot be known, such as usage when the
// metrics API is missing. Never 0: zero is a measurement.
export const NOT_AVAILABLE = 'n/a';

const BINARY_UNITS = ['B', 'Ki', 'Mi', 'Gi', 'Ti', 'Pi'] as const;

export function formatCores(cores: number): string {
  const millicores = Math.round(cores * 1000);
  return millicores < 1000 ? `${millicores}m` : `${Number(cores.toFixed(2))}`;
}

export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  // Judged on the rounded figure, so 1048575 B moves up to 1Mi and does not
  // read 1024Ki.
  while (Number(value.toFixed(unit === 0 ? 0 : 1)) >= 1024 && unit < BINARY_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${Number(value.toFixed(unit === 0 ? 0 : 1))}${BINARY_UNITS[unit]}`;
}

// "used / requested". A missing figure shows as n/a on its own side, so a
// workload that requests nothing still shows what it uses and a missing
// metrics source never reads as zero usage.
export function usageText(
  used: number | null | undefined,
  requested: number | null | undefined,
  format: (value: number) => string
): string {
  const side = (value: number | null | undefined) =>
    value === null || value === undefined ? NOT_AVAILABLE : format(value);
  return `${side(used)} / ${side(requested)}`;
}

// The two largest units, such as "3d 4h", "2h 5m" or "45s". Headlamp's own
// formatter drops the minutes from 21h55m and reads 1h5m as 65m, which loses
// what a runtime tile is for.
export function formatRuntime(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) {
    return `${days}d ${hours}h`;
  }
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds % 60}s`;
  }
  return `${seconds}s`;
}

export interface Runtime {
  text: string;
  // Where the figure comes from, or why there is none.
  source: string;
}

// Time since creation, while the workload is running. The workload keeps no
// history of its phases, so a suspended, queued or ended one has no runtime to
// show: counting on would read a day of suspension as a day of work. A
// creation time ahead of the clock is a skewed clock, and 0s would claim a
// measurement that was not made.
export function runtimeOf(
  creationTimestamp: string | undefined,
  phases: readonly string[],
  now: number
): Runtime {
  if (hasEnded(phases)) {
    return { text: NOT_AVAILABLE, source: 'ended, no end time is kept' };
  }
  if (!isRunning(phases)) {
    return {
      text: NOT_AVAILABLE,
      source: isSuspended(phases) ? 'suspended, not running' : 'not running yet',
    };
  }
  const created = Date.parse(creationTimestamp ?? '');
  if (Number.isNaN(created)) {
    return { text: NOT_AVAILABLE, source: 'no creation time' };
  }
  if (created > now) {
    return { text: NOT_AVAILABLE, source: 'creation time is ahead of this clock' };
  }
  return { text: formatRuntime(now - created), source: 'since metadata.creationTimestamp' };
}

export interface Pods {
  text: string;
  // Ready/total per top-level component, such as "driver 1/1 · workers 22/23".
  // Absent when the workload has no component below the root to break down.
  breakdown?: string;
  // Where the figure comes from, or why it may be low.
  source: string;
}

// Ready/total pods of the whole workload, with the same figure per top-level
// component. The attribution's first rollup is the root, which counts every
// attributed pod; the breakdown names only the components directly below it,
// because a nested component's pods are already in its parent's figure and
// listing both would count them twice. A component with no pods still shows,
// as 0/0: its absence is the fact a reader is looking for. Pods no component
// claimed are in neither figure, so they are named in the source instead of
// silently missing from the total.
export function podsOf(attribution: PodAttribution, topLevelComponents: readonly string[]): Pods {
  const [root, ...components] = attribution.Components;
  if (!root) {
    return { text: NOT_AVAILABLE, source: 'pod attribution unavailable' };
  }
  const wanted = new Set(topLevelComponents);
  const breakdown = components
    .filter(component => wanted.has(component.Name))
    .map(component => `${component.Name} ${component.Ready}/${component.Total}`)
    .join(' · ');
  const notes = ['ready/total from pod attribution'];
  if (attribution.Unattributed.length > 0) {
    notes.push(`${attribution.Unattributed.length} unattributed`);
  }
  if (attribution.Warnings.length > 0) {
    notes.push('counts may be low');
  }
  return {
    text: `${root.Ready}/${root.Total}`,
    breakdown: breakdown || undefined,
    source: notes.join(', '),
  };
}
