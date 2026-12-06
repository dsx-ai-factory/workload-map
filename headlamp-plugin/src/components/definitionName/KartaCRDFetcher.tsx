// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useEffect } from 'react';
import { KARTA_CRD_NAME } from '../../lib/karta/definitions';

export interface KartaCRDFetcherProps {
  cluster: string;
  onReadable: (cluster: string, readable: boolean) => void;
}

// Reads the Karta CRD of one cluster and reports whether it could be read, so a
// table makes that one read per cluster and not one per row. Renders nothing.
export function KartaCRDFetcher({ cluster, onReadable }: KartaCRDFetcherProps) {
  const [kartaCRD] = K8s.ResourceClasses.CustomResourceDefinition.useGet(
    KARTA_CRD_NAME,
    undefined,
    { cluster }
  );
  const readable = !!kartaCRD;

  useEffect(() => {
    onReadable(cluster, readable);
    return () => onReadable(cluster, false);
  }, [cluster, readable, onReadable]);

  return null;
}
