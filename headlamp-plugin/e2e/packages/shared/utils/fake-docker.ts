// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// For unit tests: puts a fake docker first on the PATH, so code that runs
// docker touches nothing real. The script reads FAKE_DOCKER_STATE and may log
// to FAKE_DOCKER_LOG.
export interface FakeDocker {
  dir: string;
  // Replaces the JSON the script reads, and empties the call log.
  setState(state: unknown): void;
  calls(): string[];
  restore(): void;
}

export function installFakeDocker(script: string): FakeDocker {
  const dir = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'docker'), script);
  chmodSync(join(dir, 'bin', 'docker'), 0o755);
  const saved = {
    PATH: process.env.PATH,
    FAKE_DOCKER_LOG: process.env.FAKE_DOCKER_LOG,
    FAKE_DOCKER_STATE: process.env.FAKE_DOCKER_STATE,
    E2E_LOGS_DIR: process.env.E2E_LOGS_DIR,
  };
  const log = join(dir, 'calls.log');
  const state = join(dir, 'state.json');
  process.env.PATH = `${join(dir, 'bin')}:${saved.PATH}`;
  process.env.FAKE_DOCKER_LOG = log;
  process.env.FAKE_DOCKER_STATE = state;
  // The container logs a teardown saves stay in the test's own directory.
  process.env.E2E_LOGS_DIR = join(dir, 'logs');
  return {
    dir,
    setState: value => {
      writeFileSync(state, JSON.stringify(value));
      writeFileSync(log, '');
    },
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
    restore: () => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
