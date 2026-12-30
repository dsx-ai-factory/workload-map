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
    kindFailures,
    errorsByCluster,
    warningsByCluster,
    fetchers,
  } = useWorkloadRows();
  // An error only when no cluster is left to show; otherwise the table still works.
  const clusterFailures = Object.entries(errorsByCluster);
  const partialClusters = Object.entries(warningsByCluster);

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
          {clusterFailures.length > 0 && (
            <Alert severity={error ? 'error' : 'warning'} sx={{ mb: 1 }}>
              {clusterFailures.map(([cluster, clusterError]) => (
                <div
                  key={cluster}
                >{`Unable to read cluster ${cluster}: ${clusterError.message}`}</div>
              ))}
            </Alert>
          )}
          {partialClusters.length > 0 && (
            <Alert severity="warning" sx={{ mb: 1 }}>
              {partialClusters.map(([cluster, warning]) => (
                <div
                  key={cluster}
                >{`Partial results for cluster ${cluster}: ${warning.message}`}</div>
              ))}
            </Alert>
          )}
          <WorkloadsTable
            rows={rows}
            loading={loading}
            errorMessage={error?.message}
            kindFailures={kindFailures}
            hasClusterFailure={clusterFailures.length > 0}
          />
        </>
      )}
    </SectionBox>
  );
}
