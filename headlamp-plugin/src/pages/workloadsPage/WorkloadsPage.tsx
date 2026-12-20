// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import {
  SectionBox,
  SectionFilterHeader,
  SectionHeader,
} from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Alert from '@mui/material/Alert';
import { EngineLoadError } from '../../components/engineLoadError/EngineLoadError';
import { WorkloadsTable } from '../../components/workloadsTable/WorkloadsTable';
import { useWorkloadRows } from '../../hooks/useWorkloadRows/useWorkloadRows';

// Route target for /workload-map/workloads: owns fetching, delegates rendering.
export function WorkloadsPage() {
  const {
    rows,
    loading,
    error,
    engineError,
    retryEngine,
    errorsByKind,
    errorsByCluster,
    warningsByCluster,
    fetchers,
  } = useWorkloadRows();
  // Only a cluster that produced nothing explains the kinds missing under it.
  // A cluster that still has rows does not, so its kinds report for themselves.
  const failures = [
    ...Object.entries(errorsByCluster).map(([cluster, clusterError]) => ({
      key: cluster,
      message: `Unable to read cluster ${cluster}: ${clusterError.message}`,
    })),
    ...Object.entries(warningsByCluster).map(([cluster, warning]) => ({
      key: `${cluster}-warning`,
      message: `Partial results for cluster ${cluster}: ${warning.message}`,
    })),
    ...Object.entries(errorsByKind)
      .filter(([key]) => !(key.split('/')[0] in errorsByCluster))
      .map(([key, kindError]) => ({
        key,
        message: `Unable to list ${key}: ${kindError.message}`,
      })),
  ];

  return (
    // SectionFilterHeader carries Headlamp's namespace chooser, as its own
    // list pages do. With the engine down there is no list to filter.
    <SectionBox
      title={
        engineError ? (
          <SectionHeader title="Workloads" headerStyle="main" />
        ) : (
          <SectionFilterHeader title="Workloads" headerStyle="main" />
        )
      }
      headerProps={{ noPadding: false }}
    >
      {/* Inside the page frame, so the title stays through the swap. Leaving
          out the fetchers unmounts them, and a retry mounts them fresh. */}
      {engineError ? (
        <EngineLoadError error={engineError} onRetry={retryEngine} />
      ) : (
        <>
          {fetchers}
          {failures.map(failure => (
            <Alert key={failure.key} severity="warning" sx={{ mb: 1 }}>
              {failure.message}
            </Alert>
          ))}
          <WorkloadsTable rows={rows} loading={loading} errorMessage={error?.message} />
        </>
      )}
    </SectionBox>
  );
}
