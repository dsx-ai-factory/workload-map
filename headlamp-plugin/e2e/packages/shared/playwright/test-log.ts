// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { test } from '@playwright/test';
import { stripVTControlCharacters } from 'node:util';

// What the test did and saw, kept in memory and attached to a failed test
// only (see testFor). One test runs at a time in a worker process, so one log
// serves it.
let lines: string[] = [];
let started = Date.now();
let depth = 0;

export function startTestLog(): void {
  lines = [];
  started = Date.now();
  depth = 0;
}

export function testLogLines(): string[] {
  return lines;
}

// One line, with the time since the test started, indented by the steps it is in.
export function note(line: string): void {
  const seconds = ((Date.now() - started) / 1000).toFixed(1).padStart(6);
  // Playwright colors its messages for the terminal; a file gets plain text.
  lines.push(`${seconds}s ${'  '.repeat(depth)}${stripVTControlCharacters(line)}`);
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0];
}

// Runs body as a named Playwright step, so a failure names the step and the
// report shows the steps of a test with their times. The step is boxed, so the
// failure points at the line of the test that called it, not into this helper.
// The test log gets its start, its end or failure, and how long it took.
export async function step<T>(title: string, body: () => Promise<T>): Promise<T> {
  return test.step(
    title,
    async () => {
      note(`> ${title}`);
      const begin = Date.now();
      const took = () => `${((Date.now() - begin) / 1000).toFixed(1)}s`;
      depth += 1;
      try {
        const result = await body();
        depth -= 1;
        note(`< ${title} (${took()})`);
        return result;
      } catch (error) {
        depth -= 1;
        note(`x ${title} failed after ${took()}: ${firstLine(error)}`);
        throw error;
      }
    },
    { box: true }
  );
}
