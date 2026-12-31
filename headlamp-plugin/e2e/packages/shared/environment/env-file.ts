// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

// Written by `up`. Everything a test needs to know about the environment comes
// from here, so no test hard-codes an address or a cluster name.
export interface Env {
  headlampUrl: string;
  // Cluster names as Headlamp shows them, by the key the flow gives each.
  clusters: Record<string, { name: string }>;
  // The cluster-independent flow only.
  stub?: { controlUrl: string; token: string };
}

export function loadEnv(envPath: string, upCommand: string): Env {
  if (!existsSync(envPath)) {
    throw new Error(`No environment is up. Run "${upCommand}" first.`);
  }
  return JSON.parse(readFileSync(envPath, 'utf8')) as Env;
}

// Only its owner may read it: the cluster-independent flow writes the stub token
// into it.
export function writeEnv(envPath: string, env: Env): void {
  writeFileSync(envPath, JSON.stringify(env, null, 2), { mode: 0o600 });
}
