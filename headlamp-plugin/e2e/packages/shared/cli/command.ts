// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { cpus, loadavg } from 'node:os';
import { log } from './logger.js';
import { interrupt, resumeRuns } from './process.js';

// SIGHUP comes when the terminal closes. Without a handler the tool would end at
// once and leave its detached child running.
export const SIGNAL_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
export type Signal = keyof typeof SIGNAL_CODES;

// npm and tsx forward a Ctrl-C to this process, which the terminal also sends
// it, so one keypress arrives several times within a few milliseconds.
const REPEAT_MS = 1000;

// The first signal stops the step that is running, and the caller then cleans
// up once. A second one, sent later on purpose, ends the process at once. After
// cleaningUp(), a first signal is only recorded: the teardown it asks for runs.
export function stopOnSignal(): { signal: () => Signal | undefined; cleaningUp: () => void } {
  let received: Signal | undefined;
  let receivedAt = 0;
  let cleaning = false;
  // After a hang-up the terminal is gone, and every write to it fails with EIO
  // (EPIPE for a closed pipe). Unhandled, that error would end the process
  // before the teardown the signal asks for.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EIO' && error.code !== 'EPIPE') {
        throw error;
      }
    });
  }
  for (const name of Object.keys(SIGNAL_CODES) as Signal[]) {
    process.on(name, () => {
      if (received) {
        if (Date.now() - receivedAt < REPEAT_MS) {
          return;
        }
        process.exit(SIGNAL_CODES[name]);
      }
      received = name;
      receivedAt = Date.now();
      log.error(`\n${name}: stopping`);
      if (!cleaning) {
        interrupt();
      }
    });
  }
  return {
    signal: () => received,
    cleaningUp: () => {
      cleaning = true;
    },
  };
}

// An unknown option is an error, so a typo of --keep cannot delete a setup the
// developer wanted to keep.
export function parseFlags(args: string[], known: string[], usage: string): Set<string> {
  const unknown = args.filter(flag => !known.includes(flag));
  if (unknown.length > 0) {
    log.error(`Unknown option: ${unknown.join(' ')}\n\n${usage}`);
    process.exit(1);
  }
  return new Set(args);
}

// A saturated host makes API servers and Headlamp stall, and the failures then
// look like random timeouts.
export function warnOnHighLoad(): void {
  const [load] = loadavg();
  if (load > cpus().length * 2) {
    log.warn(
      `Warning: the host load is ${load.toFixed(0)} on ${cpus().length} CPUs. ` +
        'Setup and the tests may time out. Stop other clusters or containers to speed this up.'
    );
  }
}

// Runs a command's main function and turns an error into exit code 1.
export async function main(body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (error) {
    log.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

export interface CleanUp {
  // --keep: leave a half-created environment for a developer to inspect.
  keep: boolean;
  message: string;
  teardown: () => Promise<void>;
  // Runs first on a failure, before the teardown, such as a log export. An
  // interrupt skips it.
  onFailure?: () => Promise<void>;
}

// Runs the steps of "up". On a failure or a signal it removes what the run
// created, unless --keep was given. An interrupt always cleans up, since nobody
// is there to use what is left, and then exits with 130, 143 or 129.
export async function runOrCleanUp(steps: () => Promise<void>, cleanUp: CleanUp): Promise<void> {
  const stopped = stopOnSignal();
  try {
    await steps();
    // A wait can still succeed after the signal, so the steps may end normally.
    // The interrupt then counts as a failure: what was created is removed.
    if (stopped.signal()) {
      throw new Error('interrupted');
    }
  } catch (error) {
    resumeRuns();
    // Nobody waits for logs after an interrupt, and a slow export would invite a
    // second Ctrl-C that skips the teardown. A signal during the export stops
    // the export only.
    if (!stopped.signal()) {
      await cleanUp.onFailure?.().catch(exportError => log.error(String(exportError)));
    }
    stopped.cleaningUp();
    resumeRuns();
    if (stopped.signal() || !cleanUp.keep) {
      log.error(cleanUp.message);
      await cleanUp.teardown().catch(teardownError => log.error(String(teardownError)));
    }
    const signal = stopped.signal();
    if (signal) {
      process.exit(SIGNAL_CODES[signal]);
    }
    throw error;
  }
}
