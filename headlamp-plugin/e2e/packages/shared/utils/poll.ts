// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

export function sleep(ms: number): Promise<void> {
  return new Promise(done => setTimeout(done, ms));
}

// Calls probe until it returns undefined, which means ready. Any other value is
// what the probe saw, and the last one is named in the error. An aborted signal
// ends the wait at the next probe.
export async function waitFor(
  what: string,
  timeoutMs: number,
  pauseMs: number,
  probe: () => Promise<string | undefined>,
  signal?: AbortSignal
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = 'no answer yet';
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw new Error(`interrupted while waiting for ${what}`);
    }
    const seen = await probe();
    if (seen === undefined) {
      return;
    }
    last = seen;
    await sleep(pauseMs);
  }
  throw new Error(`${what} was not ready after ${timeoutMs / 1000}s: ${last}`);
}
