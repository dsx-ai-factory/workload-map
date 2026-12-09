// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { createContext } from 'react';
import type { CheckState } from '../../lib/karta/accessReview';

// Listing Kartas and getting one are separate permissions, so a listed name can still 403.
export interface KartaAccess {
  states: ReadonlyMap<string, CheckState>;
  request: (cluster: string, name: string) => void;
}

// The same name on two clusters is unrelated, so the cluster is part of the key.
export function accessKey(cluster: string, name: string): string {
  return JSON.stringify([cluster, name]);
}

export const KartaAccessContext = createContext<KartaAccess>({
  states: new Map(),
  request: () => undefined,
});
