// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import { isShownOnMapByDefault } from './mapKinds';

describe('isShownOnMapByDefault', () => {
  it.each([
    ['', 'Pod'],
    ['apps', 'Deployment'],
    ['apps', 'StatefulSet'],
    ['apps', 'DaemonSet'],
    ['apps', 'ReplicaSet'],
    ['batch', 'Job'],
    ['batch', 'CronJob'],
    ['jobset.x-k8s.io', 'JobSet'],
  ])('is true for %s %s', (group, kind) => {
    expect(isShownOnMapByDefault(group, kind)).toBe(true);
  });

  // Custom resources are in a group that starts off, and a kind of the same
  // name in another API group is a different resource.
  it.each([
    ['ray.io', 'RayJob'],
    ['kubeflow.org', 'PyTorchJob'],
    ['example.com', 'Job'],
    ['', 'Deployment'],
    ['', 'Node'],
  ])('is false for %s %s', (group, kind) => {
    expect(isShownOnMapByDefault(group, kind)).toBe(false);
  });
});
