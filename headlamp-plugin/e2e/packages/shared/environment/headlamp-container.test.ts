// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { headlampClusterName } from './headlamp-container.js';

// Headlamp's kubeconfig loader makes the same two replacements.
test('a context name maps to the cluster name Headlamp shows', () => {
  assert.equal(headlampClusterName('a b/c'), 'a__b--c');
  assert.equal(headlampClusterName('karta'), 'karta');
});
