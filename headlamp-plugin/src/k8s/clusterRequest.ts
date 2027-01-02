// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { ApiProxy } from '@kinvolk/headlamp-plugin/lib';

// Longer than a healthy cluster needs and far shorter than the client's
// default, so a request that hangs ends as an error instead of endless dots.
const REQUEST_TIMEOUT_MS = 15000;

// The client's own timeout stops counting once the response headers arrive on
// older Headlamp versions, so a server that sends part of the body and then
// stalls was never cut off. The deadline is kept here instead: the abort
// signal replaces the client's own and ends a body read too, and the race
// settles the promise even on a version that ignores the signal.
export async function clusterRequest(path: string, cluster: string): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error('Request timed out'), { status: 408 }));
    }, REQUEST_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      ApiProxy.request(
        path,
        { cluster, timeout: REQUEST_TIMEOUT_MS, signal: controller.signal },
        false,
        true
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function discoveryPath(groupVersion: string): string {
  // The core group is served at /api/v1; every other group lives under /apis.
  return groupVersion.includes('/') ? `/apis/${groupVersion}` : `/api/${groupVersion}`;
}
