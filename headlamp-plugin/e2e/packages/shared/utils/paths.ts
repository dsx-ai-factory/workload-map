// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { resolve } from 'node:path';

const e2eDir = resolve(import.meta.dirname, '..', '..', '..');
export const repoRoot = resolve(e2eDir, '..', '..');
// One log file per flow and command, replaced by its next run. E2E_LOGS_DIR
// moves them, as the unit tests do.
export function logsDir(): string {
  return process.env.E2E_LOGS_DIR ?? resolve(e2eDir, 'logs');
}
export const pluginDir = resolve(repoRoot, 'headlamp-plugin');
const sharedDir = resolve(e2eDir, 'packages', 'shared');
export const manifestsDir = resolve(sharedDir, 'manifests');
export const imageVersionsPath = resolve(sharedDir, 'image-versions.yaml');
// The chart's Karta CRD. Both flows serve or apply it from here, never a copy.
export const kartaCrdPath = resolve(repoRoot, 'charts', 'karta', 'crds', 'run.ai_kartas.yaml');
