// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { test as base, type TestInfo } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { loadEnv } from '../environment/env-file.js';
import { HeadlampApp } from '../pages/headlamp-app.js';
import { note, startTestLog, testLogLines } from './test-log.js';

export { expect } from '@playwright/test';

// What every browser context starts with. Headlamp opens resource details in a
// drawer unless this flag is "false", and the tests cover the page mode: the
// drawer mode is deferred. Headlamp has no saved cluster selection to preload.
export function storageState(headlampUrl: string) {
  return {
    cookies: [],
    origins: [
      {
        origin: new URL(headlampUrl).origin,
        localStorage: [{ name: 'detailDrawerEnabled', value: 'false' }],
      },
    ],
  };
}

// Each flow builds its `test` from its own env file, so a spec names no path.
// Writes a log to <name>.txt in the test's output and attaches it, for a failed
// test only. The lines are read only then.
export async function attachOnFailure(
  testInfo: TestInfo,
  name: string,
  empty: string,
  read: () => Promise<string[]>
): Promise<void> {
  if (testInfo.status === testInfo.expectedStatus) {
    return;
  }
  const lines = await read();
  const file = testInfo.outputPath(`${name}.txt`);
  writeFileSync(file, `${lines.length > 0 ? lines.join('\n') : empty}\n`);
  await testInfo.attach(name, { path: file, contentType: 'text/plain' });
}

// Tracing is off by default, as it slows every test and can stall the context's
// close on a busy host. In its place a light log of the browser is kept in
// memory and attached to a failed test only: errors and warnings of the
// console, uncaught page errors, and requests that failed or answered 400 and
// up. `--trace on` records a full trace when a failure needs more. A failed
// test also gets its test log (test-log.txt): the steps it ran and what they
// saw, the end of which is printed with the failure.
const SUMMARY_LINES = 15;

export function testFor(envPath: string, upCommand: string) {
  return base.extend<{ app: HeadlampApp; browserLog: void }>({
    app: async ({ page }, use) => {
      await use(new HeadlampApp(page, loadEnv(envPath, upCommand)));
    },
    browserLog: [
      async ({ page }, use, testInfo) => {
        startTestLog();
        const started = Date.now();
        const lines: string[] = [];
        const log = (line: string) =>
          lines.push(`${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s ${line}`);
        const path = (url: string) => {
          const parsed = new URL(url);
          return parsed.pathname + parsed.search;
        };
        page.on('console', message => {
          // Chrome also logs each failed response, which the response line has.
          const repeat = message.text().startsWith('Failed to load resource');
          if ((message.type() === 'error' || message.type() === 'warning') && !repeat) {
            log(`console.${message.type()} ${message.text()}`);
          }
        });
        page.on('pageerror', error => log(`page error ${error.message}`));
        page.on('requestfailed', request =>
          log(
            `request failed ${request.method()} ${path(request.url())}: ${
              request.failure()?.errorText ?? 'unknown'
            }`
          )
        );
        page.on('response', response => {
          if (response.status() >= 400) {
            log(`${response.status()} ${response.request().method()} ${path(response.url())}`);
          }
        });
        await use();
        if (testInfo.status !== testInfo.expectedStatus) {
          // The check that failed is often in the test itself, outside any step.
          note(`x test ${testInfo.status}: ${(testInfo.error?.message ?? '').split('\n')[0]}`);
        }
        await attachOnFailure(testInfo, 'browser-log', '(nothing logged)', async () => lines);
        await attachOnFailure(testInfo, 'test-log', '(no steps ran)', async () => testLogLines());
        if (testInfo.status !== testInfo.expectedStatus) {
          // Shown under the failure, so CI output has the context without the artifact.
          console.log(
            [`Last steps (${testInfo.outputPath('test-log.txt')}):`]
              .concat(testLogLines().slice(-SUMMARY_LINES))
              .join('\n')
          );
        }
      },
      { auto: true },
    ],
  });
}
