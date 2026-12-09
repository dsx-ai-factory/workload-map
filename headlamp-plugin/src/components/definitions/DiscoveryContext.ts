// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { createContext } from 'react';
import type { ClusterDiscovery } from '../../hooks/useDefinitionRows/DefinitionsFetcher';

// Discovery changes as the clusters answer, and the table memoises its cells,
// so a cell that received it through the column definitions kept the value it
// was first rendered with. A cell that reads it from context re-renders itself.
export const DiscoveryContext = createContext<ReadonlyMap<string, ClusterDiscovery>>(new Map());
