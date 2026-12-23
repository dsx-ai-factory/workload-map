// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Runs runOrCleanUp in a child process and interrupts it, so the exit code and
// the cleanup can be read from outside.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';

let dir: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'command-'));
});

after(() => rmSync(dir, { recursive: true, force: true }));

// The steps fail at once. The export and the teardown each run two commands of
// 0.5 s. The command named by signalAt sends SIGINT to the script's whole
// process group as it starts, the way a terminal's Ctrl-C does, so the signal
// arrives while that command runs whatever the host load.
async function interruptedCleanUp(
  signalAt: string
): Promise<{ status: number | null; stdout: string }> {
  const commands = pathToFileURL(join(import.meta.dirname, 'command.ts')).href;
  const processes = pathToFileURL(join(import.meta.dirname, 'process.ts')).href;
  const script = join(dir, `cleanup-${signalAt.replace(' ', '-')}.mts`);
  writeFileSync(
    script,
    `import { runOrCleanUp } from '${commands}';
import { run } from '${processes}';
const twice = async (what: string) => {
  for (const step of [1, 2]) {
    const signal = \`\${what} \${step}\` === '${signalAt}' ? "process.kill(-process.ppid, 'SIGINT');" : '';
    await run('node', ['-e', signal + 'setTimeout(() => {}, 500)']);
    console.log(what, step);
  }
};
await runOrCleanUp(async () => { throw new Error('a step failed'); }, {
  keep: false,
  message: 'cleaning up',
  onFailure: () => twice('export'),
  teardown: () => twice('teardown'),
}).catch(() => { process.exitCode = 1; });
`
  );
  // Its own process group, so the signal to the group never reaches the test runner.
  const child = spawn(process.execPath, ['--import', 'tsx', script], {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const status = await new Promise<number | null>(resolve => child.on('close', resolve));
  clearTimeout(timer);
  return { status, stdout };
}

test('a signal during the failure export stops the export, then the teardown runs', async () => {
  const { status, stdout } = await interruptedCleanUp('export 1');
  assert.equal(status, 130);
  assert.doesNotMatch(stdout, /export 1/);
  assert.doesNotMatch(stdout, /export 2/);
  assert.match(stdout, /teardown 1/);
  assert.match(stdout, /teardown 2/);
});

test('a signal during the teardown lets its running command and the rest finish, then exits with 130', async () => {
  const { status, stdout } = await interruptedCleanUp('teardown 1');
  assert.match(stdout, /export 2/);
  assert.match(stdout, /teardown 1/);
  assert.match(stdout, /teardown 2/);
  assert.equal(status, 130);
});

// When the terminal closes, the tool gets SIGHUP and every later write to it
// fails with EIO. The script makes both streams fail that way, then hangs up on
// itself during a step. The teardown must still run, and record it in a file.
test('a hang-up whose terminal is gone still tears down, and exits with 129', async () => {
  const commands = pathToFileURL(join(import.meta.dirname, 'command.ts')).href;
  const done = join(dir, 'hangup-teardown');
  const script = join(dir, 'hangup.mts');
  writeFileSync(
    script,
    `import { writeFileSync } from 'node:fs';
import { runOrCleanUp } from '${commands}';
const gone = (stream: NodeJS.WriteStream) => {
  stream.write = ((..._args: unknown[]) => {
    process.nextTick(() =>
      stream.emit('error', Object.assign(new Error('write EIO'), { code: 'EIO' }))
    );
    return false;
  }) as typeof stream.write;
};
await runOrCleanUp(async () => {
  gone(process.stdout);
  gone(process.stderr);
  process.kill(process.pid, 'SIGHUP');
  await new Promise(resolve => setTimeout(resolve, 5000));
}, {
  keep: false,
  message: 'cleaning up',
  onFailure: async () => {},
  teardown: async () => {
    console.log('teardown');
    writeFileSync('${done}', '');
  },
}).catch(() => { process.exitCode = 1; });
`
  );
  const child = spawn(process.execPath, ['--import', 'tsx', script], { stdio: 'ignore' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const status = await new Promise<number | null>(resolve => child.on('close', resolve));
  clearTimeout(timer);
  assert.equal(existsSync(done), true, 'the teardown did not run');
  assert.equal(status, 129);
});
