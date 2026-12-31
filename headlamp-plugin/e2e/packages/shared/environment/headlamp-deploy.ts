// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { log } from '../cli/logger.js';
import { resumeRuns } from '../cli/process.js';
import { removeOwned } from './docker.js';
import { startHeadlamp, waitForHeadlamp } from './headlamp-container.js';
import { buildImage } from './headlamp-image.js';
import { buildPlugin } from './headlamp-plugin.js';
import type { RunRecord } from './run-state.js';

// Where and how a flow runs Headlamp. Each flow builds it once and uses it for
// both "up" and "reload".
export interface HeadlampTarget {
  container: string;
  image: string;
  imageContextDir: string;
  kubeconfig: string;
  networks: string[];
  // The contexts that must answer before Headlamp counts as ready.
  contexts: string[];
}

export async function buildHeadlampImage(record: RunRecord, target: HeadlampTarget): Promise<void> {
  log.info('Building the Headlamp image');
  const image = record.begin('image', target.image);
  record.created(image, await buildImage(target.imageContextDir, target.image, record.runId));
}

// Starts Headlamp, on the given port or a free one, records the port so a
// reload reuses it, and waits until it is ready. Returns the port.
export async function deployHeadlamp(
  record: RunRecord,
  target: HeadlampTarget,
  port?: number
): Promise<number> {
  log.info('Starting Headlamp');
  return startRecorded(record, target, target.container, port, started => {
    record.state.headlampPort = started;
  });
}

// Records a Headlamp container before it starts, so an interrupt leaves nothing
// that down cannot find, then starts it and waits until it is ready.
async function startRecorded(
  record: RunRecord,
  target: HeadlampTarget,
  name: string,
  port?: number,
  onStarted?: (port: number) => void
): Promise<number> {
  const container = record.begin('container', name);
  const started = await startHeadlamp({
    name,
    image: target.image,
    runId: record.runId,
    kubeconfig: target.kubeconfig,
    networks: target.networks,
    port,
  });
  onStarted?.(started.port);
  record.created(container, started.id);
  await waitForHeadlamp(name, started.port, target.contexts);
  return started.port;
}

export interface Reload {
  record: RunRecord;
  target: HeadlampTarget;
  skipBuild: boolean;
}

// After a plugin change only the image and the Headlamp container are replaced,
// on the same address. The clusters, the stub and the manifests stay.
export async function reloadHeadlamp({ record, target, skipBuild }: Reload): Promise<number> {
  const port = record.state.headlampPort;
  const old = record.resources.find(r => r.kind === 'container' && r.name === target.container);
  const image = record.resources.find(r => r.kind === 'image');
  if (!port || !old || !image) {
    throw new Error('no environment is up. Run "up" first.');
  }

  // The running Headlamp stays until the new build exists, so a failed build
  // leaves a working environment.
  if (!skipBuild) {
    log.info('Building the plugin');
    await buildPlugin();
  }
  log.info('Building the Headlamp image');
  record.created(image, await buildImage(target.imageContextDir, target.image, record.runId));

  // A check container on a temporary port proves the new build starts. It is
  // recorded and labeled before it starts, so an interrupted reload leaves
  // nothing that down cannot find, and it is removed whether or not the check
  // passes, so the next reload can use its name again.
  const checkName = `${target.container}-reload`;
  await removeCheck(record, checkName);
  log.info('Checking that the new build starts');
  try {
    await startRecorded(record, target, checkName);
  } finally {
    // An interrupt refuses new commands, so runs resume for the removal.
    resumeRuns();
    await removeCheck(record, checkName);
  }

  await removeOwned('container', old.id ?? old.name, record.runId);
  record.drop(old);
  return deployHeadlamp(record, target, port);
}

// Removes the check container of a reload, and one an earlier interrupted
// reload left behind. Only a container labeled with this run is removed.
async function removeCheck(record: RunRecord, name: string): Promise<void> {
  for (const entry of record.resources.filter(r => r.kind === 'container' && r.name === name)) {
    await removeOwned('container', entry.id ?? entry.name, record.runId);
    record.drop(entry);
  }
}
