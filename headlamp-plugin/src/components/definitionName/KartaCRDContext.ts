// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { createContext } from 'react';

// The clusters whose Karta CRD the user has been able to read. A cell that read
// it itself would add a subscription per row, and the CRD is the same for every
// row of a cluster. A cell that reads this from context re-renders itself when
// the answer changes, which a value passed through the column definitions would not.
export const KartaCRDContext = createContext<ReadonlySet<string>>(new Set());
