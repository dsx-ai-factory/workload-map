// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import Alert from '@mui/material/Alert';
import { useMemo } from 'react';
import { useClusters } from '../../hooks/useClusters/useClusters';
import { useKartaAccess } from '../../hooks/useKartaAccess/useKartaAccess';
import { useReadableCRDs } from '../../hooks/useReadableCRDs/useReadableCRDs';
import type { KindFailure } from '../../hooks/useWorkloadRows/useWorkloadRows';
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
  // Kinds that could not be listed. Their silence is not an empty result, so
  // they are reported with the table, where its filters cannot hide them.
  kindFailures?: KindFailure[];
  // A cluster produced nothing, which no kind failure accounts for.
  hasClusterFailure?: boolean;
}

// WorkloadsTable is the unified table across all Karta-described kinds.
export function WorkloadsTable({
  rows,
  loading,
  errorMessage,
  kindFailures = [],
  hasClusterFailure = false,
}: WorkloadsTableProps) {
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
        {kindFailures.length > 0 && (
          <Alert severity={rows?.length ? 'warning' : 'error'} sx={{ mb: 1 }}>
            {kindFailures.length === 1
              ? '1 kind failed to load.'
              : `${kindFailures.length} kinds failed to load.`}
            {/* Capped, so a long list does not push the table off screen. */}
            <ul style={{ margin: 0, paddingLeft: '1.25rem', maxHeight: 160, overflowY: 'auto' }}>
              {kindFailures.map(failure => {
                const message = failure.message.trim() || 'unknown error';
                const reason = /[.!?]$/.test(message) ? message : `${message}.`;
                return (
                  <li key={failure.key}>
                    {`Unable to list ${failure.kind}${
                      failure.apiVersion ? ` (${failure.apiVersion})` : ''
                    } on ${failure.cluster}: ${reason}`}
                    {failure.notReadyReason !== undefined &&
                      ` Definition not Ready${
                        failure.notReadyReason ? `: ${failure.notReadyReason}` : ''
                      }.`}
                  </li>
                );
              })}
            </ul>
            {kindFailures.some(failure => failure.notReadyReason !== undefined) &&
              'The Karta operator may be at fault for the kinds whose definition is not Ready.'}
          </Alert>
        )}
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
          emptyMessage={
            kindFailures.length > 0 || hasClusterFailure
              ? 'No workloads to show: some kinds or clusters failed to load.'
              : 'No workloads found.'
          }
        />
      </KartaAccessContext.Provider>
    </KartaCRDContext.Provider>
  );
}
