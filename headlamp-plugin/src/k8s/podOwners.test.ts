// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadPodsAndOwners, type RequestFn, type ResourceCache } from './podOwners';

const ref = (kind: string, uid: string, apiVersion = 'apps/v1') => ({
  kind,
  uid,
  apiVersion,
  controller: true,
});
// What a real pod carries: the owner is named as well.
const named = (kind: string, uid: string, apiVersion = 'apps/v1') => ({
  ...ref(kind, uid, apiVersion),
  name: `${uid}-name`,
});

// A route answers its path with or without the query the loader adds. A route
// given as a function sees the query and can answer the pages of a list.
function fakeCluster(routes: Record<string, unknown>) {
  const calls: string[] = [];
  const request: RequestFn = async path => {
    calls.push(path);
    const [route, query = ''] = path.split('?');
    if (!(route in routes)) {
      throw Object.assign(new Error(`404 ${path}`), { status: 404 });
    }
    const answer = routes[route];
    return typeof answer === 'function' ? answer(query) : answer;
  };
  return { request, calls };
}

const list = ['list', 'get'];
const appsResources = {
  resources: [
    { name: 'replicasets', kind: 'ReplicaSet', namespaced: true, verbs: list },
    { name: 'replicasets/status', kind: 'ReplicaSet', namespaced: true, verbs: ['get'] },
    { name: 'replicasets/scale', kind: 'Scale', namespaced: true, verbs: ['get'] },
    { name: 'statefulsets', kind: 'StatefulSet', namespaced: true, verbs: list },
    { name: 'statefulsets/status', kind: 'StatefulSet', namespaced: true, verbs: ['get'] },
  ],
};

describe('loadPodsAndOwners', () => {
  it('reads the replica sets between a deployment and its pods, and not the deployment', async () => {
    const { request, calls } = fakeCluster({
      '/api/v1/namespaces/ns/pods': {
        items: [
          { metadata: { name: 'p', uid: 'pod', ownerReferences: [ref('ReplicaSet', 'rs')] } },
        ],
      },
      '/apis/apps/v1': appsResources,
      '/apis/apps/v1/namespaces/ns/replicasets': {
        items: [{ metadata: { uid: 'rs', ownerReferences: [ref('Deployment', 'deploy')] } }],
      },
    });

    const result = await loadPodsAndOwners(request, 'ns', 'deploy');

    expect(result.owners.map(owner => owner.metadata.uid)).toEqual(['rs']);
    expect(result.warnings).toEqual([]);
    expect(calls.some(path => path.includes('/deployments'))).toBe(false);
  });

  it('walks more than one level and asks discovery once per group version', async () => {
    const { request, calls } = fakeCluster({
      '/api/v1/namespaces/ns/pods': {
        items: [
          { metadata: { name: 'p', uid: 'pod', ownerReferences: [ref('StatefulSet', 'sts')] } },
        ],
      },
      '/apis/apps/v1': appsResources,
      '/apis/apps/v1/namespaces/ns/statefulsets': {
        items: [{ metadata: { uid: 'sts', ownerReferences: [ref('ReplicaSet', 'rs')] } }],
      },
      '/apis/apps/v1/namespaces/ns/replicasets': { items: [{ metadata: { uid: 'rs' } }] },
    });

    const result = await loadPodsAndOwners(request, 'ns', 'lws');

    expect(result.owners.map(owner => owner.metadata.uid)).toEqual(['sts', 'rs']);
    expect(calls.filter(path => path === '/apis/apps/v1')).toHaveLength(1);
  });

  it('does not ask discovery again for a group version the caller already holds', async () => {
    const cache: ResourceCache = new Map();
    const routes = {
      '/api/v1/namespaces/ns/pods': {
        items: [
          { metadata: { name: 'p', uid: 'pod', ownerReferences: [ref('ReplicaSet', 'rs')] } },
        ],
      },
      '/apis/apps/v1': appsResources,
      '/apis/apps/v1/namespaces/ns/replicasets': { items: [{ metadata: { uid: 'rs' } }] },
    };
    const first = fakeCluster(routes);
    const second = fakeCluster(routes);

    await loadPodsAndOwners(first.request, 'ns', 'w', cache);
    await loadPodsAndOwners(second.request, 'ns', 'w', cache);

    expect(first.calls).toContain('/apis/apps/v1');
    expect(second.calls).not.toContain('/apis/apps/v1');
  });

  it('asks discovery again after it failed', async () => {
    const cache: ResourceCache = new Map();
    const pods = {
      items: [{ metadata: { name: 'p', uid: 'pod', ownerReferences: [ref('ReplicaSet', 'rs')] } }],
    };
    const broken = fakeCluster({ '/api/v1/namespaces/ns/pods': pods });
    const healthy = fakeCluster({
      '/api/v1/namespaces/ns/pods': pods,
      '/apis/apps/v1': appsResources,
      '/apis/apps/v1/namespaces/ns/replicasets': { items: [{ metadata: { uid: 'rs' } }] },
    });

    const failed = await loadPodsAndOwners(broken.request, 'ns', 'w', cache);
    // The cache entry is removed in a later turn of the event loop.
    await new Promise(resolve => setTimeout(resolve, 0));
    const retried = await loadPodsAndOwners(healthy.request, 'ns', 'w', cache);

    expect(failed.warnings).toHaveLength(1);
    expect(retried.owners).toHaveLength(1);
  });

  it('reads every page of a list', async () => {
    const { request, calls } = fakeCluster({
      '/api/v1/namespaces/ns/pods': (query: string) =>
        query.includes('continue=next%2F1')
          ? { items: [{ metadata: { name: 'b', uid: 'b' } }] }
          : { items: [{ metadata: { name: 'a', uid: 'a' } }], metadata: { continue: 'next/1' } },
    });

    const result = await loadPodsAndOwners(request, 'ns', 'w');

    expect(result.pods.map(pod => pod.metadata.name)).toEqual(['a', 'b']);
    expect(calls).toEqual([
      '/api/v1/namespaces/ns/pods?limit=500',
      '/api/v1/namespaces/ns/pods?limit=500&continue=next%2F1',
    ]);
  });

  it('does not follow a non-controller owner', async () => {
    const { request, calls } = fakeCluster({
      '/api/v1/namespaces/ns/pods': {
        items: [
          {
            metadata: {
              name: 'p',
              uid: 'pod',
              ownerReferences: [{ kind: 'Pod', uid: 'x', apiVersion: 'v1' }],
            },
          },
        ],
      },
    });

    const result = await loadPodsAndOwners(request, 'ns', 'w');

    expect(result.owners).toEqual([]);
    expect(calls).toEqual(['/api/v1/namespaces/ns/pods?limit=500']);
  });

  it('lists a cluster-scoped owner kind outside the namespace', async () => {
    const { request, calls } = fakeCluster({
      '/api/v1/namespaces/ns/pods': {
        items: [
          {
            metadata: {
              name: 'p',
              uid: 'pod',
              ownerReferences: [ref('Fleet', 'fleet', 'example.com/v1')],
            },
          },
        ],
      },
      '/apis/example.com/v1': {
        resources: [{ name: 'fleets', kind: 'Fleet', namespaced: false, verbs: list }],
      },
      '/apis/example.com/v1/fleets': { items: [{ metadata: { uid: 'fleet' } }] },
    });

    const result = await loadPodsAndOwners(request, 'ns', 'w');

    expect(result.owners).toHaveLength(1);
    expect(calls).toContain('/apis/example.com/v1/fleets?limit=500');
  });

  it('says so for a kind that is served but cannot be read or listed', async () => {
    const { request, calls } = fakeCluster({
      '/api/v1/namespaces/ns/pods': {
        items: [{ metadata: { name: 'p', uid: 'pod', ownerReferences: [ref('Mystery', 'm')] } }],
      },
      '/apis/apps/v1': {
        resources: [{ name: 'mysteries', kind: 'Mystery', namespaced: true, verbs: ['watch'] }],
      },
    });

    const result = await loadPodsAndOwners(request, 'ns', 'w');

    expect(result.warnings).toEqual([
      'Mystery cannot be read or listed, so its pods may be missing',
    ]);
    expect(calls.some(path => path.includes('mysteries'))).toBe(false);
  });

  it('warns and goes on when an owner kind cannot be read', async () => {
    const { request } = fakeCluster({
      '/api/v1/namespaces/ns/pods': {
        items: [
          { metadata: { name: 'p', uid: 'pod', ownerReferences: [ref('ReplicaSet', 'rs')] } },
        ],
      },
    });

    const result = await loadPodsAndOwners(request, 'ns', 'deploy');

    expect(result.pods).toHaveLength(1);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('ReplicaSet could not be read');
    expect(result.warnings[0]).toContain('1 owner(s)');
  });

  it.each(['../..', 'x/..', '../x/v1', 'a/b/c', 'apps/v1?x=1', 'apps/v1#frag', 'apps//v1'])(
    'does not put the apiVersion %s into a request path',
    async apiVersion => {
      const { request, calls } = fakeCluster({
        '/api/v1/namespaces/ns/pods': {
          items: [
            { metadata: { name: 'p', uid: 'pod', ownerReferences: [ref('X', 'x', apiVersion)] } },
          ],
        },
      });

      const result = await loadPodsAndOwners(request, 'ns', 'w');

      expect(calls).toEqual(['/api/v1/namespaces/ns/pods?limit=500']);
      expect(result.warnings).toEqual(['X has an invalid apiVersion, so its pods may be missing']);
    }
  );

  it.each([
    ['apps.kruise.io/v1beta1', '/apis/apps.kruise.io/v1beta1'],
    ['leaderworkerset.x-k8s.io/v1', '/apis/leaderworkerset.x-k8s.io/v1'],
    ['x-k8s.io/v1alpha2', '/apis/x-k8s.io/v1alpha2'],
  ])('reads the owners of apiVersion %s', async (apiVersion, base) => {
    const { request, calls } = fakeCluster({
      '/api/v1/namespaces/ns/pods': {
        items: [
          {
            metadata: {
              name: 'p',
              uid: 'pod',
              ownerReferences: [ref('Thing', 'thing', apiVersion)],
            },
          },
        ],
      },
      [base]: { resources: [{ name: 'things', kind: 'Thing', namespaced: true, verbs: list }] },
      [`${base}/namespaces/ns/things`]: { items: [{ metadata: { uid: 'thing' } }] },
    });

    const result = await loadPodsAndOwners(request, 'ns', 'w');

    expect(result.warnings).toEqual([]);
    expect(result.owners).toHaveLength(1);
    expect(calls).toContain(`${base}/namespaces/ns/things?limit=500`);
  });

  describe('a kind that was not served', () => {
    const pods = {
      items: [{ metadata: { name: 'p', uid: 'pod', ownerReferences: [ref('ReplicaSet', 'rs')] } }],
    };
    const clusters = () => ({
      before: fakeCluster({
        '/api/v1/namespaces/ns/pods': pods,
        '/apis/apps/v1': { resources: [] },
      }),
      after: fakeCluster({
        '/api/v1/namespaces/ns/pods': pods,
        '/apis/apps/v1': appsResources,
        '/apis/apps/v1/namespaces/ns/replicasets': { items: [{ metadata: { uid: 'rs' } }] },
      }),
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('is not asked for again on the next poll', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      const cache: ResourceCache = new Map();
      const { before, after } = clusters();

      await loadPodsAndOwners(before.request, 'ns', 'w', cache);
      vi.setSystemTime(10_000);
      const second = await loadPodsAndOwners(after.request, 'ns', 'w', cache);

      expect(after.calls).not.toContain('/apis/apps/v1');
      expect(second.warnings).toHaveLength(1);
    });

    it('is asked for again once a minute has passed, to find a CRD installed since', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      const cache: ResourceCache = new Map();
      const { before, after } = clusters();

      const first = await loadPodsAndOwners(before.request, 'ns', 'w', cache);
      vi.setSystemTime(61_000);
      const second = await loadPodsAndOwners(after.request, 'ns', 'w', cache);

      expect(first.warnings).toHaveLength(1);
      expect(second.warnings).toEqual([]);
      expect(second.owners).toHaveLength(1);
    });
  });

  // Whoever can create a pod names its owner, and the read uses the viewer's rights.
  it.each(['Node', 'Secret', 'ConfigMap'])(
    'does not read a core %s that owns a pod',
    async kind => {
      const { request, calls } = fakeCluster({
        '/api/v1/namespaces/ns/pods': {
          items: [
            { metadata: { name: 'p', uid: 'pod', ownerReferences: [named(kind, 'x', 'v1')] } },
          ],
        },
      });

      const result = await loadPodsAndOwners(request, 'ns', 'w');

      expect(result.warnings).toEqual([]);
      expect(calls).toEqual(['/api/v1/namespaces/ns/pods?limit=500']);
    }
  );

  it('reads a replication controller, the one workload kind of the core group', async () => {
    const { request } = fakeCluster({
      '/api/v1/namespaces/ns/pods': {
        items: [
          {
            metadata: {
              name: 'p',
              uid: 'pod',
              ownerReferences: [named('ReplicationController', 'rc', 'v1')],
            },
          },
        ],
      },
      '/api/v1': {
        resources: [
          {
            name: 'replicationcontrollers',
            kind: 'ReplicationController',
            namespaced: true,
            verbs: list,
          },
        ],
      },
      '/api/v1/namespaces/ns/replicationcontrollers/rc-name': { metadata: { uid: 'rc' } },
    });

    const result = await loadPodsAndOwners(request, 'ns', 'w');

    expect(result.owners.map(owner => owner.metadata.uid)).toEqual(['rc']);
  });

  it('counts the requests it made and says where the time went', async () => {
    const { request, calls } = fakeCluster({
      '/api/v1/namespaces/ns/pods': {
        items: [
          { metadata: { name: 'p', uid: 'pod', ownerReferences: [named('ReplicaSet', 'rs')] } },
        ],
      },
      '/apis/apps/v1': appsResources,
      '/apis/apps/v1/namespaces/ns/replicasets/rs-name': { metadata: { uid: 'rs' } },
    });

    const { timings } = await loadPodsAndOwners(request, 'ns', 'w');

    expect(timings.requests).toBe(calls.length);
    expect(timings.requests).toBe(3);
    expect(timings.podsMs).toBeGreaterThanOrEqual(0);
    expect(timings.ownersMs).toBeGreaterThanOrEqual(0);
  });

  describe('reading the owners by name', () => {
    const podsOwnedBy = (owners: ReturnType<typeof named>[]) => ({
      items: owners.map((owner, index) => ({
        metadata: { name: `p${index}`, uid: `pod${index}`, ownerReferences: [owner] },
      })),
    });

    it('asks for the objects the pods name, and lists nothing else', async () => {
      const { request, calls } = fakeCluster({
        '/api/v1/namespaces/ns/pods': podsOwnedBy([named('ReplicaSet', 'rs1')]),
        '/apis/apps/v1': appsResources,
        '/apis/apps/v1/namespaces/ns/replicasets/rs1-name': { metadata: { uid: 'rs1' } },
      });

      const result = await loadPodsAndOwners(request, 'ns', 'w');

      expect(result.owners.map(owner => owner.metadata.uid)).toEqual(['rs1']);
      expect(calls).toContain('/apis/apps/v1/namespaces/ns/replicasets/rs1-name');
      expect(calls.some(path => path.includes('replicasets?'))).toBe(false);
    });

    it('encodes the name of an owner into its path', async () => {
      const owner = { ...named('ReplicaSet', 'rs1'), name: '../secrets' };
      const { request, calls } = fakeCluster({
        '/api/v1/namespaces/ns/pods': podsOwnedBy([owner]),
        '/apis/apps/v1': appsResources,
      });

      await loadPodsAndOwners(request, 'ns', 'w');

      expect(calls).toContain('/apis/apps/v1/namespaces/ns/replicasets/..%2Fsecrets');
    });

    it('says nothing of an owner that is gone', async () => {
      const { request } = fakeCluster({
        '/api/v1/namespaces/ns/pods': podsOwnedBy([named('ReplicaSet', 'rs1')]),
        '/apis/apps/v1': appsResources,
      });

      const result = await loadPodsAndOwners(request, 'ns', 'w');

      expect(result.owners).toEqual([]);
      expect(result.warnings).toEqual([]);
    });

    it('warns when an owner cannot be read for another reason', async () => {
      const { request } = fakeCluster({
        '/api/v1/namespaces/ns/pods': podsOwnedBy([named('ReplicaSet', 'rs1')]),
        '/apis/apps/v1': appsResources,
        '/apis/apps/v1/namespaces/ns/replicasets/rs1-name': () => {
          throw Object.assign(new Error('forbidden'), { status: 403 });
        },
      });

      const result = await loadPodsAndOwners(request, 'ns', 'w');

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain('ReplicaSet could not be read');
      expect(result.warnings[0]).toContain('forbidden');
    });

    it('lists the kind once it has more owners than are worth asking for', async () => {
      const many = Array.from({ length: 21 }, (_, index) => named('ReplicaSet', `rs${index}`));
      const { request, calls } = fakeCluster({
        '/api/v1/namespaces/ns/pods': podsOwnedBy(many),
        '/apis/apps/v1': appsResources,
        '/apis/apps/v1/namespaces/ns/replicasets': {
          items: many.map(owner => ({ metadata: { uid: owner.uid } })),
        },
      });

      const result = await loadPodsAndOwners(request, 'ns', 'w');

      expect(result.owners).toHaveLength(21);
      expect(calls.filter(path => path.includes('/replicasets/'))).toEqual([]);
    });

    it('lists the kind when the cluster does not allow a get', async () => {
      const { request, calls } = fakeCluster({
        '/api/v1/namespaces/ns/pods': podsOwnedBy([named('ReplicaSet', 'rs1')]),
        '/apis/apps/v1': {
          resources: [
            { name: 'replicasets', kind: 'ReplicaSet', namespaced: true, verbs: ['list'] },
          ],
        },
        '/apis/apps/v1/namespaces/ns/replicasets': { items: [{ metadata: { uid: 'rs1' } }] },
      });

      const result = await loadPodsAndOwners(request, 'ns', 'w');

      expect(result.owners).toHaveLength(1);
      expect(calls).toContain('/apis/apps/v1/namespaces/ns/replicasets?limit=500');
    });

    it('reads a cluster-scoped owner by name outside the namespace', async () => {
      const { request, calls } = fakeCluster({
        '/api/v1/namespaces/ns/pods': podsOwnedBy([named('Fleet', 'fleet', 'x.io/v1')]),
        '/apis/x.io/v1': {
          resources: [{ name: 'fleets', kind: 'Fleet', namespaced: false, verbs: list }],
        },
        '/apis/x.io/v1/fleets/fleet-name': { metadata: { uid: 'fleet' } },
      });

      const result = await loadPodsAndOwners(request, 'ns', 'w');

      expect(result.owners).toHaveLength(1);
      expect(calls).toContain('/apis/x.io/v1/fleets/fleet-name');
    });
  });

  it('stops a list that never ends', async () => {
    let page = 0;
    const { request, calls } = fakeCluster({
      '/api/v1/namespaces/ns/pods': () => ({ items: [], metadata: { continue: `t${page++}` } }),
    });

    await expect(loadPodsAndOwners(request, 'ns', 'w')).rejects.toThrow('more than 100 pages');
    expect(calls).toHaveLength(100);
  });

  it('stops a list that repeats its continue token', async () => {
    const { request } = fakeCluster({
      '/api/v1/namespaces/ns/pods': () => ({ items: [], metadata: { continue: 'same' } }),
    });

    await expect(loadPodsAndOwners(request, 'ns', 'w')).rejects.toThrow('same continue token');
  });

  it('stops a list that takes too long', async () => {
    vi.useFakeTimers();
    try {
      let page = 0;
      const request: RequestFn = async () => {
        vi.setSystemTime(Date.now() + 25_000);
        return { items: [], metadata: { continue: `t${page++}` } };
      };

      await expect(loadPodsAndOwners(request, 'ns', 'w')).rejects.toThrow('took longer than 60s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails when the pods cannot be listed', async () => {
    const { request } = fakeCluster({});

    await expect(loadPodsAndOwners(request, 'ns', 'w')).rejects.toThrow('404');
  });

  it('stops on an owner cycle', async () => {
    const { request } = fakeCluster({
      '/api/v1/namespaces/ns/pods': {
        items: [{ metadata: { name: 'p', uid: 'pod', ownerReferences: [ref('ReplicaSet', 'a')] } }],
      },
      '/apis/apps/v1': appsResources,
      '/apis/apps/v1/namespaces/ns/replicasets': {
        items: [
          { metadata: { uid: 'a', ownerReferences: [ref('ReplicaSet', 'b')] } },
          { metadata: { uid: 'b', ownerReferences: [ref('ReplicaSet', 'a')] } },
        ],
      },
    });

    const result = await loadPodsAndOwners(request, 'ns', 'w');

    expect(result.owners.map(owner => owner.metadata.uid)).toEqual(['a', 'b']);
  });
});
