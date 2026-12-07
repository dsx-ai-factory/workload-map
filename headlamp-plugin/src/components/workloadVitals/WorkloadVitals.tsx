// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Paper from '@mui/material/Paper';
import Skeleton from '@mui/material/Skeleton';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { useEffect, useState } from 'react';
import { hasEnded } from '../../lib/karta/phases';
import { NOT_AVAILABLE, runtimeText } from './vitals';

interface VitalsTile {
  title: string;
  // Undefined while the figure is still being worked out.
  value?: string;
  // Where the figure comes from, or why there is none, so a reader can judge it.
  source: string;
}

interface WorkloadVitalsProps {
  creationTimestamp?: string;
  phases: string[];
  // The status could not be evaluated: the phases then say nothing about the
  // workload, so no figure that depends on them is shown.
  statusError?: string;
  // The status is still being evaluated.
  statusPending?: boolean;
  // Fixes the clock, for tests. Without it the tile follows the real one.
  now?: number;
}

// The runtime counts seconds below a minute, so the clock moves once a second:
// the page re-renders only when the workload is read again. It stands still
// when no figure is counting.
function useNow(fixed: number | undefined, ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (fixed !== undefined || !ticking) {
      return;
    }
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [fixed, ticking]);
  return fixed ?? now;
}

function VitalsTileCard({ title, value, source }: VitalsTile) {
  return (
    <Paper
      variant="outlined"
      role="group"
      aria-label={title}
      aria-busy={value === undefined}
      sx={{ p: 1.5, minWidth: 160 }}
    >
      <Typography variant="caption" color="text.secondary" component="div">
        {title}
      </Typography>
      <Typography variant="h6" component="div">
        {value ?? <Skeleton width={80} aria-hidden />}
      </Typography>
      <Typography variant="caption" color="text.secondary" component="div">
        {source}
      </Typography>
    </Paper>
  );
}

export function WorkloadVitals({
  creationTimestamp,
  phases,
  statusError,
  statusPending,
  now: fixedNow,
}: WorkloadVitalsProps) {
  // Whether the workload has ended decides the runtime, and only an evaluated
  // status says so: a pending or failed one must not count as running.
  const ticking = statusError === undefined && !statusPending && !hasEnded(phases);
  const now = useNow(fixedNow, ticking);

  let runtime: string | undefined;
  let source = 'metadata.creationTimestamp';
  if (statusError !== undefined) {
    runtime = NOT_AVAILABLE;
    source = 'status unavailable';
  } else if (statusPending) {
    runtime = undefined;
  } else {
    runtime = runtimeText(creationTimestamp, phases, now);
    if (hasEnded(phases)) {
      source = 'ended, no end time is kept';
    }
  }

  return (
    <SectionBox>
      <Stack direction="row" spacing={2} flexWrap="wrap" useFlexGap data-testid="workload-vitals">
        <VitalsTileCard title="Runtime" value={runtime} source={source} />
      </Stack>
    </SectionBox>
  );
}
