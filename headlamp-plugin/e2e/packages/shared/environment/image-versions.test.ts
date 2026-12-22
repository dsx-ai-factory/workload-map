// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { imageReference, loadImageVersions } from './image-versions.js';

test('the checked-in versions are valid and name a digest each', () => {
  const versions = loadImageVersions();
  assert.match(imageReference(versions.headlamp), /@sha256:[0-9a-f]{64}$/);
  assert.match(imageReference(versions.stub), /@sha256:[0-9a-f]{64}$/);
});

test('an image version without a sha256 digest is refused', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'versions-')), 'image-versions.yaml');
  writeFileSync(
    file,
    'headlamp: { image: a/b, version: v1, digest: latest }\n' +
      'stub: { image: a/b, version: v1, digest: latest }\n'
  );
  assert.throws(() => loadImageVersions(file), /digest must match/);
});
