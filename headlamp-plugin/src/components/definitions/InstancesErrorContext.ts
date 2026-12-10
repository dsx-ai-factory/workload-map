// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { createContext } from 'react';
import type { GroupVersionKind } from '../../lib/karta/karta.types';

// The lists behind the Instances column live in the cells, so a list that fails
// would otherwise be visible only in its own row. Cells report through this, and
// report null once the list answers or the cell goes away. Each cell reports
// under its own id: two rows can show the same kind, and one of them going away
// must not clear what the other still has to say.
export type ReportInstancesError = (
  cluster: string,
  kind: GroupVersionKind,
  error: Error | null,
  reporter: string
) => void;

export const InstancesErrorContext = createContext<ReportInstancesError>(() => {});
