// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { createContext } from 'react';
import type { DefinitionRow } from './definitionRow';

// The table re-renders a cell only when its column value changes, so a cell
// whose tooltip is richer than its column value, such as the Pending one with
// its generations, kept the row it was first rendered with. A cell that reads
// the current row from context re-renders itself.
export const DefinitionRowsContext = createContext<ReadonlyMap<string, DefinitionRow>>(new Map());
