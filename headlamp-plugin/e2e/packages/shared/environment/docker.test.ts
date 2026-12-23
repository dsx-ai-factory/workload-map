// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// The code that decides what a teardown deletes, run against a fake docker on
// the PATH, so nothing real is touched.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { log, logToFile } from '../cli/logger.js';
import { type FakeDocker, installFakeDocker } from '../utils/fake-docker.js';
import { removeOwned, teardownDocker } from './docker.js';

const RUN = 'run1';

// Answers inspect with the label the state gives an ID (or the name, for the
// name format), fails the inspect of an ID listed as broken, lists by the state,
// and logs every call.
const SCRIPT = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_DOCKER_LOG, args.join(' ') + '\\n');
const state = JSON.parse(readFileSync(process.env.FAKE_DOCKER_STATE, 'utf8'));
if (args.includes('inspect')) {
  const id = args[args.length - 1];
  if ((state.broken || []).includes(id)) {
    console.error('Error response from daemon: permission denied');
    process.exit(1);
  }
  const once = process.env.FAKE_DOCKER_STATE + '.failed-' + id;
  if ((state.flaky || []).includes(id) && !existsSync(once)) {
    writeFileSync(once, '');
    console.error('Error response from daemon: i/o timeout');
    process.exit(1);
  }
  if ((state.unreachable || []).includes(id)) {
    console.error('Cannot connect to the Docker daemon: dial unix /var/run/docker.sock: connect: no such file or directory');
    process.exit(1);
  }
  if (!(id in state.labels)) {
    console.error('Error response from daemon: No such container: ' + id);
    process.exit(1);
  }
  console.log(args.includes('{{.Name}}') ? '/' + id + '-' + 'run1' : state.labels[id]);
} else if (args[0] === 'logs') {
  if ((state.noLogs || []).includes(args[1])) {
    console.error('Error response from daemon: configured logging driver does not support reading');
    process.exit(1);
  }
  console.log('log of ' + args[1]);
} else if (args.includes('--filter')) {
  const kind = args[0] === 'ps' ? 'container' : args[0] === 'images' ? 'image' : 'network';
  console.log((state.listed[kind] || []).join('\\n'));
}
`;

let docker: FakeDocker;

function fake(
  labels: Record<string, string>,
  listed: Record<string, string[]> = {},
  broken: string[] = [],
  unreachable: string[] = [],
  noLogs: string[] = [],
  flaky: string[] = []
): void {
  docker.setState({ labels, listed, broken, unreachable, noLogs, flaky });
}

function removals(): string[] {
  return docker.calls().filter(call => /^(rm|rmi|network rm) /.test(call));
}

before(() => {
  docker = installFakeDocker(SCRIPT);
});

after(() => docker.restore());

beforeEach(() => fake({}));

test('an object with this run label is removed', async () => {
  fake({ c1: RUN });
  assert.equal(await removeOwned('container', 'c1', RUN), true);
  assert.deepEqual(removals(), ['rm --force --volumes c1']);
});

test('an object of another run, or one that is gone, is left alone', async () => {
  fake({ c1: 'other' });
  assert.equal(await removeOwned('container', 'c1', RUN), false);
  assert.equal(await removeOwned('container', 'gone', RUN), false);
  assert.deepEqual(removals(), []);
});

test('a teardown removes labeled objects it never recorded, containers first', async () => {
  fake(
    { c1: RUN, c2: RUN, i1: RUN, n1: RUN, c3: 'other' },
    { container: ['c2'], image: ['i1'], network: ['n1'] }
  );
  const failures = await teardownDocker(RUN, [
    { kind: 'container', name: 'a', state: 'created', id: 'c1', startedAt: '' },
    { kind: 'container', name: 'b', state: 'created', id: 'c3', startedAt: '' },
  ]);
  assert.deepEqual(failures, []);
  assert.deepEqual(removals(), [
    'rm --force --volumes c1',
    'rm --force --volumes c2',
    'rmi --force i1',
    'network rm n1',
  ]);
});

test('an object whose labels cannot be read is a failure, not left as foreign', async () => {
  fake({ c2: RUN }, { container: ['c1', 'c2'] }, ['c1']);
  const failures = await teardownDocker(RUN, []);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /^container c1: .*permission denied/);
  assert.deepEqual(removals(), ['rm --force --volumes c2']);
});

test('a teardown saves the log of a container it found only by its label', async () => {
  fake({ c2: RUN, c3: 'other' }, { container: ['c2'] });
  await teardownDocker(RUN, [
    { kind: 'container', name: 'b', state: 'created', id: 'c3', startedAt: '' },
  ]);
  const logs = join(docker.dir, 'logs');
  assert.equal(readFileSync(join(logs, 'c2-container.log'), 'utf8'), 'log of c2\n');
  assert.equal(existsSync(join(logs, 'c3-container.log')), false);
});

test('a daemon error that says "no such" is a failure, not a gone object', async () => {
  fake({}, { container: ['c1'] }, [], ['c1']);
  const failures = await teardownDocker(RUN, []);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /^container c1: .*connect: no such file or directory/);
});

test('a container whose log cannot be read is still removed, with a warning that says why', async () => {
  fake({ c4: RUN }, { container: ['c4'] }, [], [], ['c4']);
  const file = join(docker.dir, 'teardown.log');
  logToFile(file, 'teardown');
  await teardownDocker(RUN, []);
  log.endOutput();
  assert.deepEqual(removals(), ['rm --force --volumes c4']);
  assert.equal(existsSync(join(docker.dir, 'logs', 'c4-container.log')), false);
  assert.match(
    readFileSync(file, 'utf8'),
    /WARN +Could not save the log of container c4: .*does not support reading/
  );
});

// A rebuild moves the tag to the new image, and the old one is then found only
// by its label.
test('a teardown lists images with --all, so an untagged image is found', async () => {
  await teardownDocker(RUN, []);
  assert.ok(
    docker.calls().some(call => call.startsWith('images --all --quiet --no-trunc --filter ')),
    docker.calls().join('\n')
  );
});

test('a label read that fails once warns that the log is not saved, and the removal still runs', async () => {
  fake({ c5: RUN }, { container: ['c5'] }, [], [], [], ['c5']);
  const file = join(docker.dir, 'flaky.log');
  logToFile(file, 'teardown');
  const failures = await teardownDocker(RUN, []);
  log.endOutput();
  assert.deepEqual(failures, []);
  assert.deepEqual(removals(), ['rm --force --volumes c5']);
  assert.match(
    readFileSync(file, 'utf8'),
    /WARN +Could not read the label of container c5, so its log is not saved: .*i\/o timeout/
  );
});
