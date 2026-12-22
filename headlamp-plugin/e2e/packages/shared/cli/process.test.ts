// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { interrupt, resumeRuns, run } from './process.js';

test('an interrupt refuses new commands until runs resume', async () => {
  interrupt();
  await assert.rejects(run('node', ['--version']), /interrupted/);
  resumeRuns();
  assert.equal((await run('node', ['--version'])).code, 0);
});
