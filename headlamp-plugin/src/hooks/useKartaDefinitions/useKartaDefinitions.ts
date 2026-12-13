// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useEffect, useRef, useState } from 'react';
import { useKartaConfig } from '../../config';
import {
  Definition,
  KartaCR,
  listDefinitions,
  ListedDefinition,
  mergeDefinitions,
} from '../../lib/karta/definitions';
import { Karta } from '../../lib/karta/karta.types';
import { listCatalog } from '../../lib/karta/kartaUtil';

export interface UseKartaDefinitionsResult {
  // What workloads are read through: one definition per root kind.
  definitions: Definition[];
  // Every definition with its status, including the ones `definitions` hides.
  listed: ListedDefinition[];
  installed: boolean;
  crdMissing: boolean;
  // Whether definitions are usable at all. The catalog alone satisfies that:
  // cluster CRs refine it, so waiting on them would block what is already
  // usable, and an unreachable cluster held the table for 7.3s that way.
  loading: boolean;
  // True until the cluster's own list has answered or failed. The catalog is
  // usable before then, but its definitions read as active only because the
  // cluster CRs that could override them have not arrived.
  statusPending: boolean;
  error: Error | null;
}

// useKartaDefinitions resolves the definitions that describe workloads on one
// cluster. The cluster is required rather than optional because useList()
// defaults to every selected cluster, and definitions merge by root GVK: two
// clusters each defining Deployment would collapse into one entry, leaving a
// workload liable to be read through the other cluster's definition.
export function useKartaDefinitions(cluster: string, attempt = 0): UseKartaDefinitionsResult {
  const enableExperimental = useKartaConfig()?.enableExperimental === true;
  const [catalog, setCatalog] = useState<Karta[]>([]);
  const [catalogError, setCatalogError] = useState<Error | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  // Whether a read ever succeeded. A failed re-read keeps that catalog on
  // purpose and reports the error beside it.
  const hasCatalog = useRef(false);
  const [clusterKartas, clusterError] = KartaCR.useList({ cluster });

  useEffect(() => {
    let cancelled = false;
    setCatalogError(null);
    // After a failed read there is no catalog to keep showing, and reporting it
    // loaded meanwhile would show every definition as missing. After a good
    // one the rows already shown stay while it is read again.
    if (!hasCatalog.current) {
      setCatalogLoading(true);
    }

    listCatalog()
      .then(list => {
        if (!cancelled) {
          hasCatalog.current = true;
          setCatalog(list);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setCatalogError(err instanceof Error ? err : new Error(String(err)));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setCatalogLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const crdMissing = clusterError?.status === 404;

  // Only a 404 means the definitions are gone. Every other failure left them
  // in place and useList keeps serving the last successful list through one,
  // so they are kept and the error reported alongside them. The test is what
  // the list holds rather than which error came back, because a dropped
  // connection arrives as an Error carrying no status to classify.
  const clusterDefinitions = crdMissing
    ? []
    : (clusterKartas ?? []).map(item => item.jsonData as Karta);

  // Having received a list is what proves the CRD is there, so a failed
  // refresh after a success still counts as installed, while a first attempt
  // that never landed does not.
  const installed = clusterKartas !== null && !crdMissing;

  return {
    definitions: mergeDefinitions(catalog, clusterDefinitions, enableExperimental),
    listed: listDefinitions(catalog, clusterDefinitions, enableExperimental),
    installed,
    crdMissing,
    loading: catalogLoading,
    statusPending: clusterKartas === null && !clusterError,
    error: catalogError ?? (clusterError && !crdMissing ? clusterError : null),
  };
}
