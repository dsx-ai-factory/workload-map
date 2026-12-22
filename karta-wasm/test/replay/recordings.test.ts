// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Runs every recording under test/e2e/recorded_data through the built
// karta.wasm, with the bindings the plugin calls, in Node: no Headlamp and no
// browser. The Go replay suite runs the same recordings natively, so this
// covers what it cannot: the compiled module and its bindings.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';
import { parse } from 'yaml';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const wasmDir = join(repoRoot, 'karta-wasm');
const recordingsDir = join(repoRoot, 'test', 'e2e', 'recorded_data');
const catalogDir = join(repoRoot, 'docs', 'catalog');

const EXPORTS_DEADLINE_MS = 10_000;

interface Envelope {
  data: string | null;
  error: string | null;
}

interface KartaWasm {
  buildTree(definitionJSON: string, workloadJSON: string): Envelope;
}

interface RecordedEvent {
  kind: string;
  state?: string;
  object?: Record<string, unknown>;
}

interface Recording {
  kartaFile: string;
  kartaName: string;
  events: RecordedEvent[];
}

// operator/version/definition/flow.yaml, as the Go replay suite globs them.
function recordings(): string[] {
  return readdirSync(recordingsDir, { recursive: true, encoding: 'utf8' })
    .filter(path => path.endsWith('.yaml') && path.split(sep).length === 4)
    .sort()
    .map(path => join(recordingsDir, path));
}

interface GoRuntime {
  importObject: WebAssembly.Imports;
  run(instance: WebAssembly.Instance): Promise<void>;
}

let karta: KartaWasm;

// The module and its runtime come from the same Go toolchain: make karta-wasm
// copies wasm_exec.js next to karta.wasm, so a global copy is never used.
before(async () => {
  const wasm = join(wasmDir, 'karta.wasm');
  const runtime = join(wasmDir, 'wasm_exec.js');
  for (const file of [wasm, runtime]) {
    if (!existsSync(file)) {
      throw new Error(`${relative(repoRoot, file)} is missing. Run "make karta-wasm" first.`);
    }
  }
  runInThisContext(readFileSync(runtime, 'utf8'), { filename: runtime });
  const Go = (globalThis as unknown as { Go: new () => GoRuntime }).Go;
  const go = new Go();
  const { instance } = await WebAssembly.instantiate(readFileSync(wasm), go.importObject);
  // The module ends in select{}, so run settles only when the program exits or
  // panics: it is not awaited, and the registered global is polled instead.
  let exited = false;
  void go.run(instance).finally(() => (exited = true));
  const deadline = Date.now() + EXPORTS_DEADLINE_MS;
  while (!(globalThis as { karta?: KartaWasm }).karta) {
    if (exited) {
      throw new Error('karta.wasm exited before it registered its exports; see its output above');
    }
    if (Date.now() > deadline) {
      throw new Error(`karta.wasm did not register its exports within ${EXPORTS_DEADLINE_MS}ms`);
    }
    await new Promise(done => setTimeout(done, 10));
  }
  karta = (globalThis as unknown as { karta: KartaWasm }).karta;
  if (typeof karta.buildTree !== 'function') {
    const path = relative(repoRoot, wasm);
    throw new Error(`${path} does not export buildTree. It is stale. Run "make karta-wasm" first.`);
  }
});

const files = recordings();
const covered = new Set<string>();

test('there are recordings to replay', () => {
  assert.ok(files.length > 0, 'no recordings under test/e2e/recorded_data; run make record-e2e');
});

for (const file of files) {
  test(relative(recordingsDir, file), () => {
    const recording = parse(readFileSync(file, 'utf8')) as Recording;
    // Covered even when it fails: the failure reports it, the gap list should not.
    covered.add(recording.kartaName);
    const name = basename(recording.kartaFile);
    assert.match(name, /^[a-zA-Z0-9._-]+\.yaml$/, `suspicious kartaFile ${recording.kartaFile}`);
    // The definition is sent the way the plugin sends one: as JSON.
    const definitionJSON = JSON.stringify(parse(readFileSync(join(catalogDir, name), 'utf8')));
    let checked = 0;
    for (const [i, event] of recording.events.entries()) {
      if (event.kind !== 'STATE' || !event.state) {
        continue;
      }
      checked++;
      const envelope = karta.buildTree(definitionJSON, JSON.stringify(event.object));
      assert.equal(envelope.error, null, `event ${i} (${event.state}): ${envelope.error}`);
      const tree = JSON.parse(envelope.data ?? 'null') as { Status?: { Phases?: string[] } };
      // An empty list is the engine's Undefined, as the plugin shows it.
      const phases = tree?.Status?.Phases?.length ? tree.Status.Phases : ['Undefined'];
      assert.ok(
        phases.includes(event.state),
        `event ${i}: the engine returned ${JSON.stringify(phases)}, recorded state was ${
          event.state
        }`
      );
    }
    // A recording with nothing to replay would pass without a check.
    assert.ok(checked > 0, 'the recording has no STATE event to replay');
  });
}

// A definition without a recording is covered by neither replay. The gap is
// printed so it stays visible; a new definition ships with a recording.
after(() => {
  const catalog = readdirSync(catalogDir)
    .filter(name => name.endsWith('.yaml'))
    .map(
      name =>
        (parse(readFileSync(join(catalogDir, name), 'utf8')) as { metadata: { name: string } })
          .metadata.name
    );
  const missing = catalog.filter(name => !covered.has(name)).sort();
  if (missing.length > 0) {
    console.log(
      `\nDefinitions with no recording, not covered by any replay:\n  ${missing.join('\n  ')}`
    );
  }
});
