// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useCallback, useState } from 'react';
import { useKartaWasm } from '../useKartaWasm/useKartaWasm';

export interface UseEngineLoadResult {
  error: Error | null;
  loading: boolean;
  // Pass to every hook that reads through the engine, or retry reloads the
  // engine while they keep the failure they already hold.
  attempt: number;
  // Nothing announces that a failed download could now succeed, so retrying is
  // the user's to ask for.
  retry: () => void;
}

// Loads the engine and owns the retry counter that the pages and hooks reading
// through it share.
export function useEngineLoad(): UseEngineLoadResult {
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(previous => previous + 1), []);
  const { error, loading } = useKartaWasm(attempt);
  return { error, loading, attempt, retry };
}
