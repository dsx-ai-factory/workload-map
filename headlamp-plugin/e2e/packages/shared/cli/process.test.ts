// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { logToFile } from './logger.js';
import { interrupt, resumeRuns, run } from './process.js';

const dir = mkdtempSync(join(tmpdir(), 'process-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('an interrupt refuses new commands until runs resume', async () => {
  interrupt();
  await assert.rejects(run('node', ['--version']), /interrupted/);
  resumeRuns();
  assert.equal((await run('node', ['--version'])).code, 0);
});

test('streamed output keeps characters split across chunks and its last line', async () => {
  const path = join(dir, 'run.log');
  logToFile(path, 'run');
  // The two bytes of an e-acute arrive in two writes, and the last line has no
  // newline.
  const script =
    'process.stdout.write(Buffer.from([0x63, 0x61, 0x66, 0xc3]));' +
    'setTimeout(() => process.stdout.write(Buffer.from([0xa9, 0x0a, 0x65, 0x6e, 0x64])), 50);';
  const result = await run('node', ['-e', script], { inherit: true });
  assert.equal(result.stdout, 'caf\u00e9\nend');
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n').slice(1);
  assert.deepEqual(
    lines.map(line => line.replace(/^\S+ /, '')),
    ['OUTPUT caf\u00e9', 'OUTPUT end']
  );
});
