// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { defineConfig, devices } from '@playwright/test';
import { loadEnv } from '../environment/env-file.js';
import { StateStore } from '../environment/run-state.js';
import { storageState } from './fixtures.js';

export interface FlowConfig {
  artifactsDir: string;
  upCommand: string;
  // Per test. Real clusters on a busy host answer slower than the stub.
  timeout: number;
}

// The Playwright config of a flow. Both flows run the same way and differ only
// in where their environment is and how long a test may take.
export function playwrightConfig({ artifactsDir, upCommand, timeout }: FlowConfig) {
  // Fails fast instead of a connection error: the tests never start an environment.
  const env = loadEnv(new StateStore(artifactsDir).envPath, upCommand);
  // CI sets a limit for the whole run below the step's own, so a run where most
  // tests time out still ends here and writes its report and attachments.
  const minutes = Number(process.env.E2E_RUN_TIMEOUT_MINUTES ?? 0);
  if (!Number.isInteger(minutes) || minutes < 0) {
    throw new Error('E2E_RUN_TIMEOUT_MINUTES must be a whole number of minutes');
  }
  return defineConfig({
    testDir: './tests',
    // tests/unit holds the tool's own unit tests, run by Node's test runner
    // with no environment.
    testIgnore: 'unit/**',
    timeout,
    globalTimeout: minutes * 60_000,
    expect: { timeout: 30_000 },
    // One worker and no retries: the tests of a flow share its stub or its
    // clusters, and a flaky test must be seen as one.
    workers: 1,
    retries: 0,
    // On CI a test left with .only fails the run instead of skipping the rest.
    forbidOnly: !!process.env.CI,
    reporter: [['list'], ['html', { open: 'never' }]],
    use: {
      ...devices['Desktop Chrome'],
      // The tables format numbers for the locale, such as the pager's
      // "1-15 of 1,020", so the browser locale does not follow the host's.
      locale: 'en-US',
      baseURL: env.headlampUrl,
      storageState: storageState(env.headlampUrl),
      // Off: a failed test gets its browser log instead (see testFor).
      // `--trace on` turns it on for one run.
      trace: 'off',
      screenshot: 'only-on-failure',
    },
  });
}
