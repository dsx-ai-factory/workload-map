// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import type { StatusItem } from './statusItem';

// The 9 normalized Karta phases, worst first, each with the StatusLabel bucket
// it maps onto. One table drives the order, the buckets and the filter options,
// so a phase cannot be added to one of them and missed in the others.
const PHASES = [
  ['Failed', 'error'],
  ['Degraded', 'warning'],
  ['Suspending', 'warning'],
  ['Resuming', ''],
  ['Suspended', ''],
  ['Initializing', ''],
  ['Running', 'success'],
  ['Completed', ''],
  ['Undefined', ''],
] as const satisfies readonly (readonly [string, StatusItem['status']])[];

type KartaPhase = (typeof PHASES)[number][0];

// A workload in one of these phases has ended: it has nothing running to
// measure. Typed against the table, so a name that is not a phase does not
// compile.
const ENDED_PHASES: readonly KartaPhase[] = ['Completed', 'Failed'];

export function hasEnded(phases: readonly string[]): boolean {
  return phases.some(phase => (ENDED_PHASES as readonly string[]).includes(phase));
}

// Phases in which the workload's pods are doing their work.
const RUNNING_PHASES: readonly KartaPhase[] = ['Running', 'Degraded'];

const SUSPENDED_PHASES: readonly KartaPhase[] = ['Suspending', 'Suspended', 'Resuming'];

// A suspended workload is not doing its work even when it is also Degraded.
export function isRunning(phases: readonly string[]): boolean {
  return (
    !isSuspended(phases) &&
    phases.some(phase => (RUNNING_PHASES as readonly string[]).includes(phase))
  );
}

export function isSuspended(phases: readonly string[]): boolean {
  return phases.some(phase => (SUSPENDED_PHASES as readonly string[]).includes(phase));
}

// Shown in place of the phases when they could not be evaluated.
export const STATUS_UNAVAILABLE_LABEL = 'Unavailable';

// Worst first, so a filter offers them in the order the pills use.
export const KARTA_PHASES: readonly string[] = PHASES.map(([phase]) => phase);

// 1 for the worst phase. A phase this build does not know sorts after every
// known one, for the pills and for the table alike.
function phaseSeverity(phase: string): number {
  const index = KARTA_PHASES.indexOf(phase);
  return index === -1 ? Number.MAX_SAFE_INTEGER : index + 1;
}

// The severity of a workload's worst phase, which is the one its pills lead
// with.
export function worstPhaseSeverity(phases: readonly string[]): number {
  return Math.min(...phases.map(phaseSeverity), Number.MAX_SAFE_INTEGER);
}

// Where a workload's status sorts, worst first. Unavailable shows as an error,
// so a workload whose status could not be evaluated is placed ahead of every
// phase, as its pill is.
export function statusSeverity(phases: readonly string[], statusError?: string): number {
  return statusError === undefined ? worstPhaseSeverity(phases) : 0;
}

// What a workload's status shows: its phases, or Unavailable alone when they
// could not be evaluated. The cell and the filter both read this, so what a
// filter matches is what the cell displays.
export function statusItems(phases: readonly string[], statusError?: string): StatusItem[] {
  return statusError === undefined
    ? phaseItems(phases)
    : [{ label: STATUS_UNAVAILABLE_LABEL, status: 'error', tooltip: statusError }];
}

// A workload can match several phases at once, such as Running and Degraded.
// Each shows once, however often the engine repeats it.
export function phaseItems(phases: readonly string[]): StatusItem[] {
  return [...new Set(phases)]
    .sort((a, b) => phaseSeverity(a) - phaseSeverity(b))
    .map(phase => ({ label: phase, status: PHASES.find(([name]) => name === phase)?.[1] ?? '' }));
}
