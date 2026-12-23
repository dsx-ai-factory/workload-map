// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { isKartaStatus, manifestObjects } from './manifests.js';

export interface KartaStatus {
  conditions?: Record<string, unknown>[];
  [field: string]: unknown;
}

// The Karta statuses of a manifest set, by CR name.
export function kartaStatuses(set: string): Map<string, unknown> {
  return new Map(
    manifestObjects(set)
      .filter(isKartaStatus)
      .map(object => [object.metadata.name, object.status])
  );
}

// A Karta status as the operator would write it for the given generation of its
// CR: each condition carries that generation as observedGeneration.
export function withObservedGeneration(status: unknown, generation: number): KartaStatus {
  const { conditions, ...rest } = (status ?? {}) as KartaStatus;
  return {
    ...rest,
    conditions: (conditions ?? []).map(condition => ({
      ...condition,
      observedGeneration: generation,
    })),
  };
}
