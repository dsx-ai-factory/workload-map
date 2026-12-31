// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { log, logToFile } from './logger.js';

const dir = mkdtempSync(join(tmpdir(), 'logger-'));
after(() => rmSync(dir, { recursive: true, force: true }));

// The level and the text of each line, without the time.
function lines(path: string): string[] {
  return readFileSync(path, 'utf8')
    .trimEnd()
    .split('\n')
    .map(line => line.replace(/^\S+ /, ''));
}

test('each message and each line of child output gets its own line, with its level', () => {
  const path = join(dir, 'up.log');
  logToFile(path, 'cluster-backed up --keep');
  log.info('Creating cluster %s', 'karta');
  log.warn('two\nlines');
  log.error('failed');
  // A line split across two chunks is written once, complete.
  log.output('stdout', 'Creating clu');
  log.output('stdout', 'ster\nReady\nhalf');
  assert.deepEqual(lines(path), [
    'INFO   cluster-backed up --keep',
    'INFO   Creating cluster karta',
    'WARN   two',
    'WARN   lines',
    'ERROR  failed',
    'OUTPUT Creating cluster',
    'OUTPUT Ready',
  ]);
  // The end of the child writes the rest, and the next child starts a new line.
  log.endOutput();
  log.output('stdout', 'next\n');
  assert.deepEqual(lines(path).slice(-2), ['OUTPUT half', 'OUTPUT next']);
});

test('a new run replaces the file of the last one', () => {
  const path = join(dir, 'down.log');
  logToFile(path, 'first');
  log.info('old line');
  logToFile(path, 'second');
  assert.deepEqual(lines(path), ['INFO   second']);
});
