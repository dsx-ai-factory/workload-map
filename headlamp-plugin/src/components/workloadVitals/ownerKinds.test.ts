// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import { ownerKindsNeeded } from './ownerKinds';

const ownedBy = (apiVersion: string, kind: string, uid: string, controller = true) => ({
  metadata: { ownerReferences: [{ apiVersion, kind, uid, controller }] },
});

describe('ownerKindsNeeded', () => {
  it('names each unknown controller kind once, core group included', () => {
    expect(
      ownerKindsNeeded(
        [
          ownedBy('apps/v1', 'ReplicaSet', 'rs-1'),
          ownedBy('apps/v1', 'ReplicaSet', 'rs-2'),
          ownedBy('v1', 'ReplicationController', 'rc-1'),
          ownedBy('batch/v1', 'Job', 'job-1'),
        ],
        new Set(),
        'workload-uid'
      )
    ).toEqual([
      { group: 'apps', version: 'v1', kind: 'ReplicaSet' },
      { group: '', version: 'v1', kind: 'ReplicationController' },
      { group: 'batch', version: 'v1', kind: 'Job' },
    ]);
  });

  it('skips known owners, the workload, pods and non-controllers', () => {
    expect(
      ownerKindsNeeded(
        [
          ownedBy('apps/v1', 'ReplicaSet', 'known'),
          ownedBy('apps/v1', 'Deployment', 'workload-uid'),
          ownedBy('v1', 'Pod', 'pod-1'),
          ownedBy('apps/v1', 'StatefulSet', 'sts-1', false),
          { metadata: { ownerReferences: [{ kind: 'Job', uid: 'job-1', controller: true }] } },
        ],
        new Set(['known']),
        'workload-uid'
      )
    ).toEqual([]);
  });
});
