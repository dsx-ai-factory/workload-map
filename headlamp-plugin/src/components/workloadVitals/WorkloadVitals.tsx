// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import Paper from '@mui/material/Paper';
import Skeleton from '@mui/material/Skeleton';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { useEffect, useState } from 'react';
import type { PodAttribution } from '../../lib/karta/karta.types';
import { isRunning } from '../../status/phases';
import { NOT_AVAILABLE, podsOf, runtimeOf } from './vitals';

interface VitalsTile {
  title: string;
  // Undefined while the figure is still being worked out.
  value?: string;
  // A second figure below the first, such as the per-component breakdown.
  detail?: string;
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
  // The pods tile. Absent where no pods are read for the workload.
  pods?: PodsTileState;
}

// What the pods tile shows: the attribution once it is worked out, a pending
// figure while pods or their owners are still being read, or why there is
// none. components names the top-level components the breakdown covers.
export interface PodsTileState {
  attribution?: PodAttribution;
  components?: string[];
  pending?: boolean;
  error?: string;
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

function VitalsTileCard({ title, value, detail, source }: VitalsTile) {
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
      {detail !== undefined && (
        <Typography variant="body2" component="div">
          {detail}
        </Typography>
      )}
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
  pods,
}: WorkloadVitalsProps) {
  // Only an evaluated status says whether the workload is running: a pending or
  // failed one must not count as running.
  const ticking = statusError === undefined && !statusPending && isRunning(phases);
  const now = useNow(fixedNow, ticking);

  let runtime: string | undefined;
  let source: string;
  if (statusError !== undefined) {
    runtime = NOT_AVAILABLE;
    source = 'status unavailable';
  } else if (statusPending) {
    runtime = undefined;
    source = 'since metadata.creationTimestamp';
  } else {
    ({ text: runtime, source } = runtimeOf(creationTimestamp, phases, now));
  }

  let podsTile: VitalsTile | undefined;
  if (pods?.error !== undefined) {
    podsTile = { title: 'Pods', value: NOT_AVAILABLE, source: pods.error };
  } else if (pods?.attribution) {
    const figure = podsOf(pods.attribution, pods.components ?? []);
    podsTile = {
      title: 'Pods',
      value: figure.text,
      detail: figure.breakdown,
      source: figure.source,
    };
  } else if (pods) {
    podsTile = { title: 'Pods', source: 'ready/total from pod attribution' };
  }

  return (
    <Stack direction="row" spacing={2} flexWrap="wrap" useFlexGap data-testid="workload-vitals">
      <VitalsTileCard title="Runtime" value={runtime} source={source} />
      {podsTile && <VitalsTileCard {...podsTile} />}
    </Stack>
  );
}
