// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { run } from '../cli/process.js';
import { pluginDir } from '../utils/paths.js';
import { dockerId } from './docker.js';
import { HEADLAMP_GID, HEADLAMP_UID } from './headlamp-container.js';
import { pluginId } from './headlamp-plugin.js';
import { imageReference, loadImageVersions } from './image-versions.js';
import { runLabel } from './run-state.js';

// The official image, pinned by digest, with the built plugin copied into the
// directory Headlamp loads plugins from. Returns the image ID.
export async function buildImage(contextDir: string, tag: string, runId: string): Promise<string> {
  if (!existsSync(resolve(pluginDir, 'dist', 'main.js'))) {
    throw new Error('headlamp-plugin/dist is missing. Run "up" without --skip-build.');
  }
  rmSync(contextDir, { recursive: true, force: true });
  mkdirSync(contextDir, { recursive: true });
  cpSync(resolve(pluginDir, 'dist'), resolve(contextDir, 'dist'), { recursive: true });
  cpSync(resolve(pluginDir, 'package.json'), resolve(contextDir, 'package.json'));
  const target = `/headlamp/plugins/${pluginId()}`;
  const owner = `${HEADLAMP_UID}:${HEADLAMP_GID}`;
  writeFileSync(
    resolve(contextDir, 'Dockerfile'),
    [
      `FROM ${imageReference(loadImageVersions().headlamp)}`,
      `COPY --chown=${owner} dist/ ${target}/`,
      `COPY --chown=${owner} package.json ${target}/package.json`,
      '',
    ].join('\n')
  );
  await run('docker', ['build', '--quiet', '--label', runLabel(runId), '--tag', tag, contextDir]);
  const id = await dockerId('image', tag);
  if (!id) {
    throw new Error(`the image ${tag} was not built`);
  }
  return id;
}
