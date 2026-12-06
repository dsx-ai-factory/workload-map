// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useCallback, useContext, useMemo, useState } from 'react';
import { useClusters } from '../../hooks/useClusters/useClusters';
import type { ClusterDiscovery } from '../../hooks/useDefinitionRows/DefinitionsFetcher';
import { DataTable } from '../dataTable/DataTable';
import { KartaCRDContext } from '../definitionName/KartaCRDContext';
import { KartaCRDFetcher } from '../definitionName/KartaCRDFetcher';
import { buildDefinitionColumns } from './columns';
import type { DefinitionRow } from './definitionRow';
import { DefinitionRowsContext } from './DefinitionRowsContext';
import { DiscoveryContext } from './DiscoveryContext';
import { InstancesErrorContext, type ReportInstancesError } from './InstancesErrorContext';

export interface DefinitionsTableProps {
  rows: DefinitionRow[] | null;
  discoveryByCluster: ReadonlyMap<string, ClusterDiscovery>;
  hasKartaCRD: boolean;
  loading?: boolean;
  // Told when a list behind the Instances column fails or recovers.
  onInstancesError?: ReportInstancesError;
}

export function DefinitionsTable({
  rows,
  discoveryByCluster,
  hasKartaCRD,
  loading,
  onInstancesError,
}: DefinitionsTableProps) {
  const clusters = useClusters();
  const showCluster = clusters.length > 1;

  const columns = useMemo(
    () => buildDefinitionColumns({ hasKartaCRD, showCluster }),
    [hasKartaCRD, showCluster]
  );

  // Without a reporter of its own the table leaves the context as it found it.
  const inheritedReport = useContext(InstancesErrorContext);
  const rowsById = useMemo(() => new Map((rows ?? []).map(row => [row.id, row])), [rows]);

  const [readableCRDs, setReadableCRDs] = useState<ReadonlySet<string>>(new Set());
  const onCRDReadable = useCallback((cluster: string, readable: boolean) => {
    setReadableCRDs(previous => {
      if (previous.has(cluster) === readable) {
        return previous;
      }
      const next = new Set(previous);
      if (readable) {
        next.add(cluster);
      } else {
        next.delete(cluster);
      }
      return next;
    });
  }, []);

  return (
    <DiscoveryContext.Provider value={discoveryByCluster}>
      <DefinitionRowsContext.Provider value={rowsById}>
        <InstancesErrorContext.Provider value={onInstancesError ?? inheritedReport}>
          <KartaCRDContext.Provider value={readableCRDs}>
            {clusters.map(cluster => (
              <KartaCRDFetcher key={cluster} cluster={cluster} onReadable={onCRDReadable} />
            ))}
            <DataTable
            id="karta-definitions"
            data={rows}
            columns={columns}
            getRowId={row => row.id}
            initialSortColumnId="name"
            initialSortDesc={false}
            loading={loading}
            // Nothing is listed without a cluster, not even the built-in catalog, so
            // an empty table would otherwise read as if no definitions exist.
            emptyMessage={
              clusters.length === 0
                ? 'Select a cluster to list definitions.'
                : 'No definitions found.'
            }
            />
          </KartaCRDContext.Provider>
        </InstancesErrorContext.Provider>
      </DefinitionRowsContext.Provider>
    </DiscoveryContext.Provider>
  );
}
