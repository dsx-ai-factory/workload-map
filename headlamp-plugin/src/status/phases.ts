// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import type { DefinitionRef, PhaseColor, StatusItem } from './statusItem';

// The 9 normalized Karta phases, worst first, each with the StatusLabel bucket
// that decides its alert icon and the hue of its chip. One table drives the
// order, the buckets, the hues and the filter options, so a phase cannot be
// added to one of them and missed in the others.
const PHASES = [
  ['Failed', 'error', 'red'],
  ['Degraded', 'warning', 'orange'],
  ['Suspending', 'warning', 'amber'],
  ['Resuming', '', 'cyan'],
  ['Suspended', '', 'deepPurple'],
  ['Initializing', '', 'indigo'],
  ['Running', 'success', 'green'],
  ['Completed', '', 'blueGrey'],
  ['Undefined', '', 'grey'],
] as const satisfies readonly (readonly [string, StatusItem['status'], PhaseColor])[];

type KartaPhase = (typeof PHASES)[number][0];

const UNDEFINED_PHASE: KartaPhase = 'Undefined';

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

// The hue of a phase, for a chip that is not made from the phase items.
export function phaseColor(phase: string): PhaseColor {
  return PHASES.find(([name]) => name === phase)?.[2] ?? 'grey';
}

// What Undefined means: Karta returns it whenever no status mapping of the
// definition matched the workload.
export const UNDEFINED_PHASE_TOOLTIP = 'No status mapping matched';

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
export function statusItems(
  phases: readonly string[],
  statusError?: string,
  definition?: DefinitionRef
): StatusItem[] {
  return statusError === undefined
    ? phaseItems(phases, definition)
    : [{ label: STATUS_UNAVAILABLE_LABEL, status: 'error', tooltip: statusError }];
}

// A workload can match several phases at once, such as Running and Degraded.
// Each shows once, however often the engine repeats it. Undefined explains
// itself and points at the definition that had no mapping for it, when the
// caller knows one that can be opened.
export function phaseItems(phases: readonly string[], definition?: DefinitionRef): StatusItem[] {
  return [...new Set(phases)]
    .sort((a, b) => phaseSeverity(a) - phaseSeverity(b))
    .map((phase): StatusItem => {
      const known = PHASES.find(([name]) => name === phase);
      const item: StatusItem = {
        label: phase,
        status: known?.[1] ?? '',
        color: known?.[2] ?? 'grey',
      };
      if (phase !== UNDEFINED_PHASE) {
        return item;
      }
      return { ...item, tooltip: UNDEFINED_PHASE_TOOLTIP, ...(definition && { definition }) };
    });
}

// The chip phase of a ready count. Every pod ready is Running. Pods that have
// finished are never ready and are no fault, so they are not counted against the
// rest: all of them finished is Completed, and some not ready beyond those is
// Degraded, unless they are all still Pending, which is Initializing. No pods at all has nothing to judge, so it is Undefined, and so is a
// shortfall when it is not known how many of the pods have finished.
export function readyCountToKartaPhase(
  ready: number,
  total: number,
  finished: number | undefined,
  pending = 0
): string {
  if (total === 0) {
    return UNDEFINED_PHASE;
  }
  if (finished === undefined) {
    return ready === total ? 'Running' : UNDEFINED_PHASE;
  }
  if (finished === total) {
    return 'Completed';
  }
  const rest = total - finished;
  if (ready === rest) {
    return 'Running';
  }
  // Pods that are only starting are no fault yet.
  return pending > 0 && ready + pending === rest ? 'Initializing' : 'Degraded';
}
