// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import Alert from '@mui/material/Alert';
import AlertTitle from '@mui/material/AlertTitle';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';

interface EngineLoadErrorProps {
  error: Error;
  onRetry: () => void;
}

// Full-page state for a failed engine download or instantiation. No workload
// can be described without the engine, so this replaces the page rather than
// sitting beside a table that cannot be trusted.
export function EngineLoadError({ error, onRetry }: EngineLoadErrorProps) {
  return (
    <Alert
      severity="error"
      variant="outlined"
      sx={{ my: 4, p: 3 }}
      action={
        <Button color="inherit" size="small" onClick={onRetry}>
          Retry
        </Button>
      }
    >
      <AlertTitle component="h2">The Karta engine failed to load</AlertTitle>
      The WebAssembly engine that describes workloads could not be started, so no workload can be
      shown. Check that the browser supports WebAssembly and that the plugin assets are reachable,
      then retry.
      <Box component="pre" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', mt: 1, mb: 0 }}>
        {error.message}
      </Box>
    </Alert>
  );
}
