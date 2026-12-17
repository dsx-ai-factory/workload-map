// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import type { Karta } from '../lib/karta/karta.types';
import type { StatusItem } from './statusItem';

// 'not-applicable' is not an operator verdict: it is what a catalog definition
// shows, because it is built in and has no cluster resource for the operator to
// report on, whether or not an operator is installed or the cluster answers.
export type ReadyState = 'ready' | 'not-ready' | 'stale' | 'unknown' | 'not-applicable';

export interface ReadyCondition {
  state: ReadyState;
  reason?: string;
  message?: string;
  // Of an unknown one: the operator reported Ready as Unknown, as opposed to
  // no Ready condition being there at all.
  reported?: boolean;
  // Of a stale one: the generation of the spec and the one the operator last
  // handled, which say how far behind it is.
  generation?: number;
  observedGeneration?: number;
}

// Worst first, so an ascending sort lists what needs attention before what is
// fine.
const READY_STATES_BY_SEVERITY: ReadyState[] = [
  'not-ready',
  'stale',
  'unknown',
  'ready',
  'not-applicable',
];

export function readySortRank(condition: ReadyCondition): number {
  return READY_STATES_BY_SEVERITY.indexOf(condition.state);
}

// No Ready condition means the operator has not reconciled the CR, which
// usually means it is not running.
export function readyCondition(karta: Karta): ReadyCondition {
  const condition = karta.status?.conditions?.find(item => item.type === 'Ready');
  // The operator stamps the generation it reconciled on each condition, so a
  // lower one than the CR's means the verdict predates the latest spec edit.
  if (
    condition?.observedGeneration !== undefined &&
    karta.metadata.generation !== undefined &&
    condition.observedGeneration < karta.metadata.generation
  ) {
    return {
      state: 'stale',
      generation: karta.metadata.generation,
      observedGeneration: condition.observedGeneration,
    };
  }
  switch (condition?.status) {
    case 'True':
      return { state: 'ready' };
    case 'False':
      return { state: 'not-ready', reason: condition.reason, message: condition.message };
    case 'Unknown':
      return {
        state: 'unknown',
        reported: true,
        reason: condition.reason,
        message: condition.message,
      };
    default:
      return { state: 'unknown' };
  }
}

export function readyStatusItem(condition: ReadyCondition): StatusItem {
  switch (condition.state) {
    case 'ready':
      return { label: 'Ready', status: 'success' };
    case 'not-applicable':
      return {
        label: 'N/A',
        status: '',
        plain: true,
        tooltip: 'Built-in definition shipped with Karta. The operator reports no status for it.',
      };
    case 'not-ready':
      return {
        label: 'Not Ready',
        status: 'error',
        tooltip: [condition.reason, condition.message].filter(Boolean).join(': ') || 'Not ready',
      };
    case 'stale':
      return {
        label: 'Pending',
        status: 'warning',
        // The numbers tell a slow operator from a stuck one.
        tooltip:
          condition.generation !== undefined && condition.observedGeneration !== undefined
            ? `Waiting for the operator to observe the latest spec (generation ${condition.observedGeneration} of ${condition.generation})`
            : 'Waiting for the operator to observe the latest spec',
      };
    default:
      return {
        label: 'Unknown',
        status: '',
        tooltip: condition.reported
          ? [
              'Readiness is unknown',
              [condition.reason, condition.message].filter(Boolean).join(': '),
            ]
              .filter(Boolean)
              .join(': ')
          : 'No Ready condition reported: the Karta operator may not be running',
      };
  }
}
