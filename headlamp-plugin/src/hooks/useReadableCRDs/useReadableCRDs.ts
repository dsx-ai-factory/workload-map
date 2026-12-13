// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useCallback, useState } from 'react';

// The clusters whose Karta CRD could be read, and the callback a
// KartaCRDFetcher reports each cluster through. A table reads the CRD once per
// cluster this way, and its definition links share the answer.
export function useReadableCRDs(): [
  ReadonlySet<string>,
  (cluster: string, readable: boolean) => void
] {
  const [readable, setReadable] = useState<ReadonlySet<string>>(new Set());
  const report = useCallback((cluster: string, isReadable: boolean) => {
    setReadable(previous => {
      if (previous.has(cluster) === isReadable) {
        return previous;
      }
      const next = new Set(previous);
      if (isReadable) {
        next.add(cluster);
      } else {
        next.delete(cluster);
      }
      return next;
    });
  }, []);
  return [readable, report];
}
