// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';

// state.json: what one run created. It is the only input of teardown.
export type ResourceKind = 'cluster' | 'container' | 'image' | 'network';

// One thing the tool created. It is recorded before the create, so a create that
// is interrupted is still found. `creating` means its ID is not known yet.
export interface Resource {
  kind: ResourceKind;
  name: string;
  id?: string;
  state: 'creating' | 'created';
  startedAt: string;
}

export interface State {
  // Random and unique to the run. Every docker object carries it as a label, so
  // a match on it proves ownership, and a name never does.
  runId: string;
  resources: Resource[];
  // The Headlamp port, kept so a reload publishes the same address.
  headlampPort?: number;
}

const KINDS: readonly string[] = ['cluster', 'container', 'image', 'network'];
const STATES: readonly string[] = ['creating', 'created'];

function isResource(value: unknown): value is Resource {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    KINDS.includes(r.kind as string) &&
    typeof r.name === 'string' &&
    STATES.includes(r.state as string) &&
    typeof r.startedAt === 'string' &&
    (r.id === undefined || typeof r.id === 'string')
  );
}

// Checks the shape of a parsed state file, since a cast of JSON checks nothing.
function isState(value: unknown): value is State {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const s = value as Record<string, unknown>;
  return (
    typeof s.runId === 'string' &&
    s.runId !== '' &&
    Array.isArray(s.resources) &&
    s.resources.every(isResource) &&
    (s.headlampPort === undefined || Number.isInteger(s.headlampPort))
  );
}

export const RUN_LABEL = 'karta-e2e-run';

// The label every docker object of the run carries, as key=value.
export function runLabel(runId: string): string {
  return `${RUN_LABEL}=${runId}`;
}

// Every docker object is named with the run id, so two runs from two worktrees
// never collide.
export function perRunName(prefix: string, runId: string): string {
  return `${prefix}-${runId}`;
}

// The state file of one flow. It is the only input of teardown, so teardown can
// never remove something the tool did not create.
export class StateStore {
  readonly statePath: string;
  readonly envPath: string;

  constructor(readonly artifactsDir: string) {
    this.statePath = resolve(artifactsDir, 'state.json');
    this.envPath = resolve(artifactsDir, 'env.json');
  }

  // The run the state file records, or undefined when no environment is up.
  open(): RunRecord | undefined {
    if (!existsSync(this.statePath)) {
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.statePath, 'utf8'));
      if (!isState(parsed)) {
        throw new Error('it is not a run state');
      }
      return new RunRecord(this, parsed);
    } catch (error) {
      throw new Error(
        `${this.statePath} cannot be read (${String(error)}). ` +
          'Delete what it names by hand, then remove the file.'
      );
    }
  }

  // One environment per flow: a second "up" would lose track of the first.
  assertNotUp(): void {
    if (this.open()) {
      throw new Error(`an environment is already up (${this.statePath}). Run "down" first.`);
    }
  }

  requireUp(): RunRecord {
    const record = this.open();
    if (!record) {
      throw new Error('no environment is up. Run "up" first.');
    }
    return record;
  }

  create(): RunRecord {
    const record = new RunRecord(this, { runId: randomBytes(6).toString('hex'), resources: [] });
    record.save();
    return record;
  }

  // Written to a temporary file first, so a crash never leaves half a state file.
  // The directory holds client keys and certificates, so only its owner may open it.
  write(state: State): void {
    mkdirSync(this.artifactsDir, { recursive: true, mode: 0o700 });
    chmodSync(this.artifactsDir, 0o700);
    writeFileSync(`${this.statePath}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(`${this.statePath}.tmp`, this.statePath);
  }

  remove(): void {
    rmSync(this.statePath, { force: true });
  }

  // The end of a teardown. When something was left behind, the state file stays
  // so "down" can run again. Otherwise the generated files go, and the state file
  // goes last.
  finishTeardown(failures: string[], generated: string[]): void {
    if (failures.length > 0) {
      throw new Error(
        `teardown left some things behind, state.json is kept:\n${failures.join('\n')}`
      );
    }
    for (const path of [...generated, this.envPath]) {
      rmSync(path, { recursive: true, force: true });
    }
    this.remove();
  }
}

// The ledger of one run: every resource is recorded before it is created and
// saved after each change.
export class RunRecord {
  constructor(private readonly store: StateStore, readonly state: State) {}

  get runId(): string {
    return this.state.runId;
  }

  get resources(): Resource[] {
    return this.state.resources;
  }

  save(): void {
    this.store.write(this.state);
  }

  begin(kind: ResourceKind, name: string): Resource {
    const resource: Resource = {
      kind,
      name,
      state: 'creating',
      startedAt: new Date().toISOString(),
    };
    this.state.resources.push(resource);
    this.save();
    return resource;
  }

  created(resource: Resource, id: string): void {
    resource.id = id;
    resource.state = 'created';
    this.save();
  }

  drop(resource: Resource): void {
    this.state.resources = this.state.resources.filter(entry => entry !== resource);
    this.save();
  }
}
