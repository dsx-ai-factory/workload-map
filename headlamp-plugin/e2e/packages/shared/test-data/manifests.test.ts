// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalogDefinitions } from './catalog.js';
import { crdObjects, manifestWorkloads } from './manifests.js';

interface CrdSpec {
  group: string;
  names: { kind: string };
  versions: { name: string; served: boolean }[];
}

const SETS = ['karta', 'plain'];

// The minimal CRDs are copies that nothing tracks. This fails offline when a
// catalog change moves a version a manifest relies on.
test('each manifest workload kind is served by a CRD and defined by the catalog', () => {
  const served = new Set(
    crdObjects().flatMap(crd => {
      const spec = crd.spec as CrdSpec;
      return spec.versions
        .filter(version => version.served)
        .map(version => `${spec.group}/${version.name}/${spec.names.kind}`);
    })
  );
  const defined = new Set(catalogDefinitions().map(d => `${d.group}/${d.version}/${d.kind}`));
  for (const set of SETS) {
    for (const object of manifestWorkloads(set)) {
      const key = `${object.apiVersion}/${object.kind}`;
      assert.ok(served.has(key), `no CRD serves ${key}, used by ${object.metadata.name}`);
      assert.ok(defined.has(key), `the catalog has no definition of ${key}`);
    }
  }
});

test('a manifest workload has no owner and sits in a namespace', () => {
  for (const set of SETS) {
    for (const object of manifestWorkloads(set)) {
      assert.ok(object.metadata.namespace, `${object.metadata.name} has no namespace`);
      assert.equal(object.metadata.ownerReferences, undefined);
    }
  }
});

test('each manifest name belongs to one cluster', () => {
  const names = SETS.flatMap(set => manifestWorkloads(set).map(object => object.metadata.name));
  assert.equal(new Set(names).size, names.length);
});
