// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useMemo } from 'react';
import { useClusters } from '../../hooks/useClusters/useClusters';
import { useKartaAccess } from '../../hooks/useKartaAccess/useKartaAccess';
import { useReadableCRDs } from '../../hooks/useReadableCRDs/useReadableCRDs';
import { WorkloadRow } from '../../hooks/useWorkloadRows/workloadRow.types';
import { DataTable } from '../dataTable/DataTable';
import { KartaAccessContext } from '../definitionName/KartaAccessContext';
import { KartaCRDContext } from '../definitionName/KartaCRDContext';
import { KartaCRDFetcher } from '../definitionName/KartaCRDFetcher';
import { buildWorkloadColumns, OPTIONAL_COLUMN_IDS } from './columns';

export interface WorkloadsTableProps {
  rows: WorkloadRow[] | null;
  loading?: boolean;
  errorMessage?: string | null;
}

// WorkloadsTable is the unified table across all Karta-described kinds.
export function WorkloadsTable({ rows, loading, errorMessage }: WorkloadsTableProps) {
  const clusters = useClusters();
  const showCluster = clusters.length > 1;

  const columns = useMemo(() => buildWorkloadColumns(showCluster), [showCluster]);

  // The Undefined chip links to its definition. The CRD is read once per
  // cluster and the access checks are batched, so a table of many Undefined
  // rows makes no request per row.
  const kartaAccess = useKartaAccess(clusters);
  const [readableCRDs, onCRDReadable] = useReadableCRDs();

  return (
    <KartaCRDContext.Provider value={readableCRDs}>
      <KartaAccessContext.Provider value={kartaAccess}>
        {clusters.map(cluster => (
          <KartaCRDFetcher key={cluster} cluster={cluster} onReadable={onCRDReadable} />
        ))}
        <DataTable
          id="workload-map-workloads"
          data={rows}
          columns={columns}
          getRowId={row => row.id}
          initialSortColumnId="age"
          // The age accessor is negated so that ascending is newest first, which
          // is how Headlamp's own resource tables sort it.
          initialSortDesc={false}
          hiddenColumnIds={[...OPTIONAL_COLUMN_IDS]}
          loading={loading}
          errorMessage={errorMessage}
          emptyMessage="No workloads found."
        />
      </KartaAccessContext.Provider>
    </KartaCRDContext.Provider>
  );
}
