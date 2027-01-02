// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import { formatSeconds } from '../../hooks/useLoadTimings/useLoadTimings';

export interface LoadStage {
  key: string;
  label: string;
}

// While the page loads: every stage and whether it is ready, so the wait is not
// one spinner. Once it has loaded: one line with when each stage was ready, and
// how long after the one before it.
export function LoadTimings({
  stages,
  times,
  compact = false,
}: {
  stages: LoadStage[];
  times: Record<string, number>;
  compact?: boolean;
}) {
  if (compact) {
    const done = stages.filter(stage => stage.key in times);
    const last = Math.max(0, ...done.map(stage => times[stage.key]));
    let before = 0;
    const parts = done.map(stage => {
      const part = `${stage.label} ${formatSeconds(times[stage.key])} (+${formatSeconds(
        Math.max(0, times[stage.key] - before)
      )})`;
      before = Math.max(before, times[stage.key]);
      return part;
    });
    return (
      <Typography variant="caption" color="text.secondary" data-testid="load-timings">
        {`Loaded in ${formatSeconds(last)}. ${parts.join(' · ')}`}
      </Typography>
    );
  }

  return (
    <Box data-testid="load-progress" sx={{ mt: 1 }}>
      {stages.map(stage => {
        const at = times[stage.key];
        return (
          <Typography
            key={stage.key}
            variant="body2"
            color={at === undefined ? 'text.disabled' : 'text.primary'}
            data-testid={`load-stage-${stage.key}`}
            data-ready={at !== undefined}
          >
            {at === undefined ? `${stage.label}: waiting` : `${stage.label}: ${formatSeconds(at)}`}
          </Typography>
        );
      })}
    </Box>
  );
}
