// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useClusters } from '../../hooks/useClusters/useClusters';
import type { ClusterDiscovery } from '../../hooks/useDefinitionRows/DefinitionsFetcher';
import { useKartaAccess } from '../../hooks/useKartaAccess/useKartaAccess';
import { DataTable } from '../dataTable/DataTable';
import { KartaAccessContext } from '../definitionName/KartaAccessContext';
import { KartaCRDContext } from '../definitionName/KartaCRDContext';
import { KartaCRDFetcher, type ReportCRDError } from '../definitionName/KartaCRDFetcher';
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
  onCRDError?: ReportCRDError;
  // Told when the access checks of a cluster failed, or recovered.
  onAccessError?: ReportCRDError;
  // A new attempt re-reads the CRD and re-asks failed access checks.
  crdAttempts?: ReadonlyMap<string, number>;
}

export function DefinitionsTable({
  rows,
  discoveryByCluster,
  hasKartaCRD,
  loading,
  onInstancesError,
  onCRDError,
  onAccessError,
  crdAttempts,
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

  const kartaAccess = useKartaAccess(clusters, crdAttempts);

  // A failed check leaves its name as text, so the page is told to offer Retry.
  const failedChecks = [...kartaAccess.states]
    .filter(([, state]) => state === 'failed')
    .map(([key]) => (JSON.parse(key) as [string, string])[0]);
  const failedClusters = [...new Set(failedChecks)].sort().join('\n');
  useEffect(() => {
    const failed = new Set(failedClusters ? failedClusters.split('\n') : []);
    clusters.forEach(cluster =>
      onAccessError?.(
        cluster,
        failed.has(cluster) ? new Error('Some access checks did not complete') : null
      )
    );
  }, [clusters, failedClusters, onAccessError]);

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
            <KartaAccessContext.Provider value={kartaAccess}>
              {clusters.map(cluster => (
                <KartaCRDFetcher
                  key={`${cluster}:${crdAttempts?.get(cluster) ?? 0}`}
                  cluster={cluster}
                  onReadable={onCRDReadable}
                  onError={onCRDError}
                />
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
            </KartaAccessContext.Provider>
          </KartaCRDContext.Provider>
        </InstancesErrorContext.Provider>
      </DefinitionRowsContext.Provider>
    </DiscoveryContext.Provider>
  );
}
