// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { StateStore } from './run-state.js';

let dir: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'run-state-'));
});

after(() => rmSync(dir, { recursive: true, force: true }));

test('the state file and its directory are private to their owner', () => {
  const store = new StateStore(join(dir, 'artifacts-mode'));
  store.create();
  assert.equal(statSync(store.statePath).mode & 0o777, 0o600);
  assert.equal(statSync(store.artifactsDir).mode & 0o777, 0o700);
});

test('a state file that cannot be read is named, not ignored', () => {
  const store = new StateStore(join(dir, 'artifacts-broken'));
  store.create();
  writeFileSync(store.statePath, '{');
  assert.throws(() => store.open(), /cannot be read/);
  // Valid JSON of the wrong shape is refused the same way, and the file stays.
  for (const content of ['null', '[]', '{"runId":"r1"}', '{"runId":"r1","resources":[{}]}']) {
    writeFileSync(store.statePath, content);
    assert.throws(() => store.open(), /cannot be read \(Error: it is not a run state\)/);
    assert.equal(existsSync(store.statePath), true);
  }
  writeFileSync(store.statePath, '{"runId":"r1","resources":[]}');
  assert.equal(store.open()?.runId, 'r1');
});

test('a teardown that left something keeps the state file', () => {
  const store = new StateStore(join(dir, 'artifacts-left'));
  store.create();
  assert.throws(() => store.finishTeardown(['container c1: busy'], []), /state.json is kept/);
  assert.ok(existsSync(store.statePath));
});

test('a clean teardown removes the generated files, env.json and the state file', () => {
  const store = new StateStore(join(dir, 'artifacts-clean'));
  store.create();
  const generated = join(store.artifactsDir, 'headlamp.kubeconfig');
  writeFileSync(generated, 'x');
  writeFileSync(store.envPath, '{}');
  store.finishTeardown([], [generated]);
  for (const file of [generated, store.envPath, store.statePath]) {
    assert.equal(existsSync(file), false, file);
  }
});
