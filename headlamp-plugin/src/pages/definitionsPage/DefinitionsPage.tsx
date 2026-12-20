// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { SectionBox, SectionHeader } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import { DefinitionsTable } from '../../components/definitions/DefinitionsTable';
import { EngineLoadError } from '../../components/engineLoadError/EngineLoadError';
import { useDefinitionRows } from '../../hooks/useDefinitionRows/useDefinitionRows';
import { isForbidden } from '../../k8s/isForbidden';

const FAILURE_MESSAGES = {
  definitions: { forbidden: 'Not allowed to list definitions for', other: 'Partial results for' },
  instances: {
    forbidden: 'Not allowed to count instances on',
    other: 'Unable to count instances on',
  },
  links: {
    forbidden: 'Not allowed to read the Karta CRD on',
    other: 'Unable to link definition names on',
  },
};

// Route target for /workload-map/definitions: one row per definition per selected
// cluster.
export function DefinitionsPage() {
  const {
    rows,
    loading,
    failures,
    discoveryByCluster,
    hasKartaCRD,
    retry,
    engineError,
    retryEngine,
    crdAttempts,
    reportCRDError,
    reportAccessError,
    reportInstancesError,
    fetchers,
  } = useDefinitionRows();

  // As in Headlamp's own lists, a 403 is the user's permissions, not a fault.
  const alerts = failures.map(failure => ({
    ...failure,
    forbidden: isForbidden(failure.error),
  }));

  return (
    <SectionBox title={<SectionHeader title="Definitions" headerStyle="main" />}>
      {/* Inside the page frame, so the title stays through the swap. Leaving
          out the fetchers unmounts them, and a retry mounts them fresh to
          read the catalog again. */}
      {engineError ? (
        <EngineLoadError error={engineError} onRetry={retryEngine} />
      ) : (
        <>
          {fetchers}
          {alerts.map(({ cluster, scope, error, forbidden }) => (
            <Alert
              key={`${cluster}:${scope}`}
              severity={forbidden ? 'info' : 'warning'}
              sx={{ mb: 1 }}
            >
              {`${FAILURE_MESSAGES[scope][forbidden ? 'forbidden' : 'other']} cluster ${cluster}: ${
                error.message
              }`}
            </Alert>
          ))}
          {/* One for the whole list: Retry reloads the clusters that failed, and a
              403 is not something asking again can change. */}
          {alerts.some(({ forbidden }) => !forbidden) && (
            <Button variant="outlined" size="small" onClick={retry} sx={{ mb: 1 }}>
              Retry
            </Button>
          )}
          {/* Origin is left out when no cluster has the CRD, since every row would
              carry the same value, so the source is said once here instead. */}
          {!hasKartaCRD && (
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
              Showing definitions from the embedded catalog
            </Typography>
          )}
          <DefinitionsTable
            rows={rows}
            discoveryByCluster={discoveryByCluster}
            hasKartaCRD={hasKartaCRD}
            loading={loading}
            onInstancesError={reportInstancesError}
            onCRDError={reportCRDError}
            onAccessError={reportAccessError}
            crdAttempts={crdAttempts}
          />
        </>
      )}
    </SectionBox>
  );
}
