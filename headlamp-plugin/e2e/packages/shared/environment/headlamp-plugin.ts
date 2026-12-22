// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { existsSync, readFileSync } from 'node:fs';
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

export async function buildPlugin(): Promise<void> {
  if (!existsSync(resolve(pluginDir, 'node_modules'))) {
    await run('npm', ['--prefix', pluginDir, 'ci'], { inherit: true });
  }
  await run('make', ['karta-wasm'], { cwd: repoRoot, inherit: true });
  await run('npm', ['--prefix', pluginDir, 'run', 'build'], { inherit: true });
}
