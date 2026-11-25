// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useMemo } from 'react';
import { useClusters } from '../../hooks/useClusters/useClusters';
import type { ClusterDiscovery } from '../../hooks/useDefinitionRows/DefinitionsFetcher';
import { DataTable } from '../dataTable/DataTable';
import { buildDefinitionColumns } from './columns';
import type { DefinitionRow } from './definitionRow';
import { DiscoveryContext } from './DiscoveryContext';

export interface DefinitionsTableProps {
  rows: DefinitionRow[] | null;
  discoveryByCluster: Record<string, ClusterDiscovery>;
  showOrigin: boolean;
  loading?: boolean;
  errorMessage?: string | null;
}

export function DefinitionsTable({
  rows,
  discoveryByCluster,
  showOrigin,
  loading,
  errorMessage,
}: DefinitionsTableProps) {
  const clusters = useClusters();
  const showCluster = clusters.length > 1;

  const columns = useMemo(
    () => buildDefinitionColumns({ showOrigin, showCluster }),
    [showOrigin, showCluster]
  );

  return (
    <DiscoveryContext.Provider value={discoveryByCluster}>
      <DataTable
        id="karta-definitions"
        data={rows}
        columns={columns}
        initialSortColumnId="name"
        initialSortDesc={false}
        loading={loading}
        errorMessage={errorMessage}
        // Nothing is listed without a cluster, not even the built-in catalog, so
        // an empty table would otherwise read as if no definitions exist.
        emptyMessage={
          clusters.length === 0 ? 'Select a cluster to list definitions.' : 'No definitions found.'
        }
      />
    </DiscoveryContext.Provider>
  );
}
