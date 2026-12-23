// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { log } from '../cli/logger.js';
import { run } from '../cli/process.js';
import { logsDir } from '../utils/paths.js';
import { sleep } from '../utils/poll.js';
import { type Resource, RUN_LABEL, runLabel } from './run-state.js';

export type DockerKind = 'container' | 'image' | 'network';

const MISSING_MOUNT = 'bind source path does not exist';
const MOUNT_ATTEMPTS = 15;

export async function assertDocker(): Promise<void> {
  await run('docker', ['info', '--format', '{{.ServerVersion}}']).catch(() => {
    throw new Error('docker is not running');
  });
}

// The ID of a container, image or network, or undefined when it does not exist.
export async function dockerId(kind: DockerKind, name: string): Promise<string | undefined> {
  const result = await run('docker', [kind, 'inspect', '--format', '{{.Id}}', name], {
    allowFailure: true,
  });
  return result.code === 0 ? result.stdout.trim() : undefined;
}

// Refuses a name that is already taken, since the tool would not own it.
export async function assertFree(kind: DockerKind, name: string): Promise<void> {
  if (await dockerId(kind, name)) {
    throw new Error(`a ${kind} named ${name} already exists, and this run did not create it`);
  }
}

// The host port a container port is published on.
async function publishedPort(container: string, containerPort: number): Promise<number> {
  const { stdout } = await run('docker', ['port', container, `${containerPort}/tcp`]);
  const port = Number(stdout.trim().split('\n')[0].split(':').pop());
  if (!Number.isInteger(port)) {
    throw new Error(`${container} publishes no port for ${containerPort}: ${stdout}`);
  }
  return port;
}

export interface ContainerSpec {
  name: string;
  image: string;
  runId: string;
  // The networks the container joins: the first at start, the others after.
  networks: string[];
  // One container port, published on 127.0.0.1 only: on hostPort when it is
  // given, so an address stays valid, and on a random port otherwise.
  publish: { containerPort: number; hostPort?: number };
  // Host files or directories, mounted read-only.
  mounts: { source: string; target: string }[];
  // The command line after the image.
  args: string[];
}

// Starts a container that carries the run label. Returns its ID and host port.
export async function runContainer(spec: ContainerSpec): Promise<{ id: string; port: number }> {
  const [first, ...others] = spec.networks;
  const { containerPort, hostPort } = spec.publish;
  const args = [
    'run',
    '--detach',
    '--name',
    spec.name,
    '--label',
    runLabel(spec.runId),
    '--network',
    first,
    '--publish',
    `127.0.0.1:${hostPort ?? ''}:${containerPort}`,
    ...spec.mounts.flatMap(mount => [
      '--mount',
      `type=bind,source=${mount.source},target=${mount.target},readonly`,
    ]),
    spec.image,
    ...spec.args,
  ];
  // Docker Desktop shares host files with its VM with a delay, so a directory
  // made a moment ago can be missing there. Docker refuses such a mount before
  // it creates anything, so the run is safe to repeat.
  for (let attempt = 1; ; attempt++) {
    const result = await run('docker', args, { allowFailure: true });
    if (result.code === 0) {
      break;
    }
    if (attempt === MOUNT_ATTEMPTS || !result.stderr.includes(MISSING_MOUNT)) {
      throw new Error(
        `docker ${args.join(' ')} exited with ${result.code}\n${result.stderr.trim()}`
      );
    }
    await sleep(1000);
  }
  for (const network of others) {
    await run('docker', ['network', 'connect', network, spec.name]);
  }
  const id = await dockerId('container', spec.name);
  if (!id) {
    throw new Error(`the container ${spec.name} did not start`);
  }
  return { id, port: await publishedPort(spec.name, containerPort) };
}

// Docker's answers to an inspect of an object that does not exist. Other
// errors, such as "connect: no such file or directory" when the daemon socket
// is missing, are not matched.
const NOT_FOUND =
  /^(Error|Error response from daemon): (No such (container|image|network|object): |network \S+ not found)/m;

// The run label of an object, or undefined when the object is gone. Any other
// failed inspect throws: it proves neither that the object is gone nor that it
// belongs to another run.
async function runLabelOf(kind: DockerKind, id: string): Promise<string | undefined> {
  const labels = kind === 'network' ? '.Labels' : '.Config.Labels';
  const result = await run(
    'docker',
    [kind, 'inspect', '--format', `{{index ${labels} "${RUN_LABEL}"}}`, id],
    { allowFailure: true }
  );
  if (result.code === 0) {
    return result.stdout.trim();
  }
  if (NOT_FOUND.test(result.stderr)) {
    return undefined;
  }
  throw new Error(`could not read the labels of ${kind} ${id}: ${result.stderr.trim()}`);
}

// The objects that carry the run label, whether or not their ID was recorded:
// a process that stopped between the create and the write left them.
async function listByRunLabel(kind: DockerKind, runId: string): Promise<string[]> {
  const filter = `label=${runLabel(runId)}`;
  const args = {
    container: ['ps', '--all', '--quiet', '--no-trunc', '--filter', filter],
    // Without --all, an image that lost its tag to a rebuild may not be listed.
    image: ['images', '--all', '--quiet', '--no-trunc', '--filter', filter],
    network: ['network', 'ls', '--quiet', '--no-trunc', '--filter', filter],
  }[kind];
  const { stdout } = await run('docker', args);
  return [...new Set(stdout.split('\n').filter(Boolean))];
}

const REMOVE = {
  container: ['rm', '--force', '--volumes'],
  image: ['rmi', '--force'],
  network: ['network', 'rm'],
} as const;

// Removes a docker object only if it still carries this run's label. A name
// never proves ownership, and an ID alone does not either once it is reused.
export async function removeOwned(kind: DockerKind, id: string, runId: string): Promise<boolean> {
  if ((await runLabelOf(kind, id)) !== runId) {
    return false;
  }
  await run('docker', [...REMOVE[kind], id]);
  return true;
}

// A container's own output, such as the stub's or Headlamp's, is gone once the
// container is removed, so teardown saves it next to the command logs. The run
// ID is left out of the file name, so the next run replaces the file.
async function saveContainerLog(id: string, runId: string): Promise<void> {
  const inspect = await run('docker', ['container', 'inspect', '--format', '{{.Name}}', id], {
    allowFailure: true,
  });
  const logs = await run('docker', ['logs', id], { allowFailure: true });
  for (const result of [inspect, logs]) {
    if (result.code !== 0) {
      throw new Error(result.stderr.trim() || `exit ${result.code}`);
    }
  }
  const name = inspect.stdout
    .trim()
    .replace(/^\//, '')
    .replace(new RegExp(`-${runId}$`), '');
  mkdirSync(logsDir(), { recursive: true });
  writeFileSync(resolve(logsDir(), `${name}-container.log`), logs.stdout + logs.stderr);
  log.info(`Saved the ${name} container log`);
}

// The objects of one kind the run recorded, and every one that carries its
// label.
async function candidates(
  kind: DockerKind,
  runId: string,
  resources: Resource[]
): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const resource of resources) {
    if (resource.kind === kind && resource.id) {
      ids.add(resource.id);
    }
  }
  for (const id of await listByRunLabel(kind, runId)) {
    ids.add(id);
  }
  return ids;
}

// Deletes the docker objects the run recorded and every one that carries its
// label: containers first, then images, then networks. Saves the log of each
// container this run owns before removing it. Returns what failed.
export async function teardownDocker(runId: string, resources: Resource[]): Promise<string[]> {
  const failures: string[] = [];
  for (const kind of ['container', 'image', 'network'] as const) {
    const ids = await candidates(kind, runId, resources);
    if (kind === 'container') {
      for (const id of ids) {
        // A failed read is retried by the removal below, which reports it if it
        // fails again. Here it only costs the log, so it is a warning.
        const owned = await runLabelOf(kind, id).then(
          label => label === runId,
          error => {
            log.warn(
              `Could not read the label of container ${id}, so its log is not saved: ${String(
                error
              )}`
            );
            return false;
          }
        );
        if (owned) {
          await saveContainerLog(id, runId).catch(error =>
            log.warn(`Could not save the log of container ${id}: ${String(error)}`)
          );
        }
      }
    }
    for (const id of ids) {
      try {
        await removeOwned(kind, id, runId);
      } catch (error) {
        failures.push(`${kind} ${id}: ${String(error)}`);
      }
    }
  }
  return failures;
}

export async function createNetwork(name: string, runId: string): Promise<string> {
  const { stdout } = await run('docker', ['network', 'create', '--label', runLabel(runId), name]);
  return stdout.trim();
}
