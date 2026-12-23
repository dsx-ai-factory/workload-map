// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useCallback, useRef, useState } from 'react';

export interface LoadTimer {
  // When each stage was first ready, in milliseconds after the page began.
  times: Record<string, number>;
  // Records a stage as ready. The first call for a stage is the one that counts.
  mark: (stage: string) => void;
}

// Tells what the page waits on. The stages of a page overlap, since one waits for
// another, so each is told by the moment it was ready and not by how long it ran.
export function useLoadTimings(): LoadTimer {
  const started = useRef(performance.now());
  const [times, setTimes] = useState<Record<string, number>>({});

  const mark = useCallback((stage: string) => {
    const at = Math.round(performance.now() - started.current);
    setTimes(previous => (stage in previous ? previous : { ...previous, [stage]: at }));
  }, []);

  return { times, mark };
}

export function formatSeconds(milliseconds: number): string {
  return `${(milliseconds / 1000).toFixed(2)} s`;
}
