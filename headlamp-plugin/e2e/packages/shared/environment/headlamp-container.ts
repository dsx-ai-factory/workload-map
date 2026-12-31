// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { chmodSync, chownSync } from 'node:fs';
import { run, runSignal } from '../cli/process.js';
import { waitFor } from '../utils/poll.js';
import { runContainer } from './docker.js';
import { pluginId } from './headlamp-plugin.js';

// The uid and gid the official image runs Headlamp as.
export const HEADLAMP_UID = 100;
export const HEADLAMP_GID = 101;

// The port Headlamp listens on inside its container.
const HEADLAMP_PORT = 4466;
const KUBECONFIG_TARGET = '/tmp/kubeconfig';

// Headlamp names a cluster after its kubeconfig context, but replaces each "/"
// with "--" and each space with "__", since the name is a URL segment. This
// is the name a user sees.
export function headlampClusterName(context: string): string {
  return context.replaceAll('/', '--').replaceAll(' ', '__');
}

export interface HeadlampStart {
  name: string;
  image: string;
  runId: string;
  kubeconfig: string;
  // The networks the container joins: the first at start, the others after.
  networks: string[];
  // A fixed port keeps the address in env.json valid across a reload.
  port?: number;
}

// Starts Headlamp in non-in-cluster mode with the one kubeconfig file mounted
// read-only. Returns the container ID and the port, which binds to loopback only.
export function startHeadlamp(start: HeadlampStart): Promise<{ id: string; port: number }> {
  return runContainer({
    name: start.name,
    image: start.image,
    runId: start.runId,
    networks: start.networks,
    publish: { containerPort: HEADLAMP_PORT, hostPort: start.port },
    mounts: [{ source: start.kubeconfig, target: KUBECONFIG_TARGET }],
    args: [`-kubeconfig=${KUBECONFIG_TARGET}`, '-plugins-dir=/headlamp/plugins'],
  });
}

// Ready means the plugin is loaded and every context answers its version.
export async function waitForHeadlamp(
  container: string,
  port: number,
  contexts: string[],
  timeoutMs = 120_000
): Promise<void> {
  const get = async (path: string): Promise<unknown> => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal: AbortSignal.any([AbortSignal.timeout(5000), runSignal()]),
    });
    if (!response.ok) {
      throw new Error(`${path} answered ${response.status}`);
    }
    return response.json();
  };
  const id = pluginId();
  try {
    await waitFor(
      'Headlamp',
      timeoutMs,
      1000,
      async () => {
        try {
          const plugins = (await get('/plugins')) as (string | { name?: string; path?: string })[];
          const names = plugins.map(p => (typeof p === 'string' ? p : p.path ?? p.name ?? ''));
          if (!names.some(name => name.split('/').includes(id))) {
            return `plugins: ${names.join(',') || 'none'}`;
          }
          for (const context of contexts) {
            await get(`/clusters/${encodeURIComponent(headlampClusterName(context))}/version`);
          }
          return undefined;
        } catch (error) {
          return String(error);
        }
      },
      runSignal()
    );
  } catch (error) {
    // The logs only help explain the failure: when they cannot be read, for
    // example after an interrupt or a failed docker logs, the readiness error is
    // thrown as it is.
    const logs = await run('docker', ['logs', '--tail', '30', container], {
      allowFailure: true,
    }).then(
      ({ stdout, stderr, code }) => (code === 0 ? `\n${(stdout + stderr).trim()}` : ''),
      () => ''
    );
    if (!logs) {
      throw error;
    }
    throw new Error(`${error instanceof Error ? error.message : String(error)}${logs}`, {
      cause: error,
    });
  }
}

// The container reads the kubeconfig through a bind mount, which keeps the host
// owner and mode on Linux. The file can hold a client key, so it is not made
// world-readable when it can be handed to the Headlamp user instead. The
// artifacts directory is 0700 either way, so no other host user can open it.
export function protectKubeconfig(file: string): void {
  chmodSync(file, 0o600);
  if (process.platform !== 'linux') {
    return;
  }
  try {
    chownSync(file, HEADLAMP_UID, HEADLAMP_GID);
  } catch {
    chmodSync(file, 0o644);
  }
}
