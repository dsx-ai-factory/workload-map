// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { run } from '../cli/process.js';
import { pluginDir, repoRoot } from '../utils/paths.js';

// The plugin directory is the `name` in package.json, so it follows the plugin
// id, as in a deployed Headlamp.
export function pluginId(): string {
  const { name } = JSON.parse(readFileSync(resolve(pluginDir, 'package.json'), 'utf8')) as {
    name: string;
  };
  return name;
}

// npm writes node_modules/.package-lock.json on each install, so a lock file
// newer than it means the installed packages are not the ones the lock names.
function isInstallCurrent(): boolean {
  const lock = resolve(pluginDir, 'package-lock.json');
  const installed = resolve(pluginDir, 'node_modules', '.package-lock.json');
  return existsSync(installed) && statSync(lock).mtimeMs <= statSync(installed).mtimeMs;
}

export async function buildPlugin(): Promise<void> {
  if (!isInstallCurrent()) {
    await run('npm', ['--prefix', pluginDir, 'ci'], { inherit: true });
  }
  await run('make', ['karta-wasm'], { cwd: repoRoot, inherit: true });
  await run('npm', ['--prefix', pluginDir, 'run', 'build'], { inherit: true });
}
