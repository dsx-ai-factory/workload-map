// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { createContext } from 'react';
import type { GroupVersionKind } from '../../lib/karta/karta.types';

// The lists behind the Instances column live in the cells, so a list that fails
// would otherwise be visible only in its own row. Cells report through this, and
// report null once the list answers or the cell goes away.
export type ReportInstancesError = (
  cluster: string,
  kind: GroupVersionKind,
  error: Error | null
) => void;

export const InstancesErrorContext = createContext<ReportInstancesError>(() => {});
