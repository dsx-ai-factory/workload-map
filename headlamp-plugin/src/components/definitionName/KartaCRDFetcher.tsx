// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useEffect, useRef } from 'react';
import { KARTA_CRD_NAME } from '../../lib/karta/definitions';
import { isForbidden } from '../../lib/karta/isForbidden';

// Told when the CRD read failed in a way a retry may fix, and with null once it no longer has.
export type ReportCRDError = (cluster: string, error: Error | null) => void;

export interface KartaCRDFetcherProps {
  cluster: string;
  onReadable: (cluster: string, readable: boolean) => void;
  onError?: ReportCRDError;
}

// Reads the Karta CRD of one cluster and reports whether it could be read, so a
// table makes that one read per cluster and not one per row. Renders nothing.
// The query keeps a failed answer while mounted, so a retry is a new mount (keyed by attempt).
export function KartaCRDFetcher({ cluster, onReadable, onError }: KartaCRDFetcherProps) {
  const [kartaCRD, error] = K8s.ResourceClasses.CustomResourceDefinition.useGet(
    KARTA_CRD_NAME,
    undefined,
    { cluster }
  );
  // 403 and 404 are permissions or a missing CRD; retrying changes neither.
  const status = (error as { status?: number } | null)?.status;
  const refused = !!error && (isForbidden(error) || status === 404);
  // The cached CRD can come back together with a fresh refusal, which wins.
  const readable = !!kartaCRD && !refused;
  const fault = !kartaCRD && error && !refused ? error : null;
  const faultRef = useRef<Error | null>(fault);
  faultRef.current = fault;
  const faultMessage = fault?.message ?? null;

  useEffect(() => {
    onReadable(cluster, readable);
    return () => onReadable(cluster, false);
  }, [cluster, readable, onReadable]);

  useEffect(() => {
    onError?.(cluster, faultRef.current);
    return () => onError?.(cluster, null);
  }, [cluster, faultMessage, onError]);

  return null;
}
