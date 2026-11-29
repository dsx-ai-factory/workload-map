// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { SectionBox, SectionHeader } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import { DefinitionsTable } from '../../components/definitions/DefinitionsTable';
import { useDefinitionRows } from '../../hooks/useDefinitionRows/useDefinitionRows';

const FAILURE_MESSAGES = {
  definitions: { forbidden: 'Not allowed to list definitions for', other: 'Partial results for' },
  instances: {
    forbidden: 'Not allowed to count instances on',
    other: 'Unable to count instances on',
  },
};

// Route target for /karta/definitions: one row per definition per selected
// cluster.
export function DefinitionsPage() {
  const { rows, loading, failures, discoveryByCluster, showOrigin, retry, fetchers } =
    useDefinitionRows();

  // As in Headlamp's own lists, a 403 is the user's permissions, not a fault.
  const alerts = failures.map(failure => ({
    ...failure,
    forbidden: (failure.error as Error & { status?: number }).status === 403,
  }));

  return (
    <SectionBox title={<SectionHeader title="Definitions" headerStyle="main" />}>
      {fetchers}
      {alerts.map(({ cluster, scope, error, forbidden }) => (
        <Alert key={cluster} severity={forbidden ? 'info' : 'warning'} sx={{ mb: 1 }}>
          {`${FAILURE_MESSAGES[scope][forbidden ? 'forbidden' : 'other']} cluster ${cluster}: ${
            error.message
          }`}
        </Alert>
      ))}
      {/* One for the whole list: Retry reloads every cluster, and a 403 is not
          something asking again can change. */}
      {alerts.some(({ forbidden }) => !forbidden) && (
        <Button variant="outlined" size="small" onClick={retry} sx={{ mb: 1 }}>
          Retry
        </Button>
      )}
      <DefinitionsTable
        rows={rows}
        discoveryByCluster={discoveryByCluster}
        showOrigin={showOrigin}
        loading={loading}
      />
    </SectionBox>
  );
}
