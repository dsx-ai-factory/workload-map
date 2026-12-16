// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Requires karta-wasm/karta.wasm + wasm_exec.js to already be built:
// `make karta-wasm` from the repo root (or `make headlamp-plugin-build`,
// which builds it before running the plugin's tests).

import * as crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as perfHooks from 'node:perf_hooks';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { getKartaWasm } = vi.hoisted(() => ({ getKartaWasm: vi.fn() }));
vi.mock('./karta', () => ({ getKartaWasm }));

import type { Karta, Pod, Workload, WorkloadTree } from './karta.types';
import { attributePods, buildTree, evaluatePhases, listCatalog } from './kartaUtil';

const KARTA_WASM_DIR = path.resolve(__dirname, '../../../../karta-wasm');
const WASM_PATH = path.join(KARTA_WASM_DIR, 'karta.wasm');
const WASM_EXEC_PATH = path.join(KARTA_WASM_DIR, 'wasm_exec.js');

beforeAll(async () => {
  if (!existsSync(WASM_PATH) || !existsSync(WASM_EXEC_PATH)) {
    throw new Error(
      `${WASM_PATH} not found — run "make karta-wasm" from the repo root before running this test.`
    );
  }

  // wasm_exec.js is a browser-targeted script that assigns globalThis.Go; it
  // expects a couple of globals a plain Node process doesn't provide.
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.crypto ??= crypto.webcrypto;
  globals.performance ??= perfHooks.performance;

  require(WASM_EXEC_PATH);

  const GoRuntime = globals.Go as new () => {
    importObject: WebAssembly.Imports;
    run(instance: WebAssembly.Instance): Promise<void>;
  };
  const go = new GoRuntime();
  const { instance } = await WebAssembly.instantiate(readFileSync(WASM_PATH), go.importObject);
  go.run(instance);

  const exported = globals.karta as Record<string, unknown> | undefined;
  for (const name of ['buildTree', 'attributePods', 'listCatalog']) {
    if (typeof exported?.[name] !== 'function') {
      throw new Error(
        `${WASM_PATH} does not export ${name}. It is stale. Run "make karta-wasm" from the repo root.`
      );
    }
  }

  getKartaWasm.mockResolvedValue(globals.karta);
}, 20_000);

function podFixture(phase: string): Workload {
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: 'contract-pod', namespace: 'default' },
    spec: { containers: [{ name: 'main', image: 'busybox' }] },
    status: { phase },
  };
}

describe('listCatalog', () => {
  it('returns the embedded catalog, including the built-in Pod definition', async () => {
    const catalog = await listCatalog();

    expect(catalog.length).toBeGreaterThan(0);
    expect(
      catalog.some(k => k.spec?.structureDefinition?.rootComponent?.kind?.kind === 'Pod')
    ).toBe(true);
  });
});

describe('against the built-in Pod definition', () => {
  let podDefinition: Karta;

  beforeAll(async () => {
    const catalog = await listCatalog();
    const found = catalog.find(
      k => k.spec?.structureDefinition?.rootComponent?.kind?.kind === 'Pod'
    );
    if (!found) {
      throw new Error('expected the embedded catalog to contain the built-in Pod definition');
    }
    podDefinition = found;
  });

  describe('buildTree', () => {
    it('matches the Running phase (the Pod definition has no child components, so Children is empty)', async () => {
      const tree = await buildTree(podDefinition, podFixture('Running'));

      expect(tree.Status?.Phases).toEqual(['Running']);
      expect(tree.Children).toEqual([]);
    });

    it('rejects with the real Go error for an invalid definition', async () => {
      await expect(buildTree({} as Karta, podFixture('Running'))).rejects.toThrow();
    });
  });

  describe('evaluatePhases', () => {
    it('reads the phases off the tree', async () => {
      await expect(evaluatePhases(podDefinition, podFixture('Failed'))).resolves.toEqual([
        'Failed',
      ]);
    });

    it('rejects with the real Go error for an invalid definition', async () => {
      await expect(evaluatePhases({} as Karta, podFixture('Running'))).rejects.toThrow();
    });
  });
});

describe('attributePods', () => {
  function podNamed(name: string, ready: boolean, labels: Record<string, string>): Pod {
    return {
      metadata: { name, namespace: 'default', labels, ownerReferences: [{ uid: 'uid-owner' }] },
      status: { conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }] },
    };
  }

  // Two components told apart by a pod label, so no instance selector is needed.
  const definition = {
    apiVersion: 'run.ai/v1alpha1',
    kind: 'Karta',
    metadata: { name: 'duo' },
    spec: {
      structureDefinition: {
        rootComponent: {
          name: 'duo',
          kind: { group: 'example.com', version: 'v1', kind: 'Duo' },
          statusDefinition: {
            phaseDefinition: { path: '.status.phase' },
            statusMappings: { running: [{ byPhase: 'running' }] },
          },
        },
        childComponents: [
          {
            name: 'leader',
            ownerRef: 'duo',
            specDefinition: { podSpecPath: '.spec.leader' },
            podSelector: {
              componentTypeSelector: { keyPath: '.metadata.labels["role"]', value: 'leader' },
            },
          },
          {
            name: 'worker',
            ownerRef: 'duo',
            specDefinition: { podSpecPath: '.spec.worker' },
            podSelector: {
              componentTypeSelector: { keyPath: '.metadata.labels["role"]', value: 'worker' },
            },
          },
        ],
      },
    },
  } as unknown as Karta;

  const workload: Workload = {
    apiVersion: 'example.com/v1',
    kind: 'Duo',
    metadata: { name: 'duo-1', namespace: 'default', uid: 'uid-owner' },
    spec: {
      leader: { containers: [{ name: 'main', image: 'busybox' }] },
      worker: { containers: [{ name: 'main', image: 'busybox' }] },
    },
  };

  it('maps pods to components and counts the ready ones', async () => {
    const tree = await buildTree(definition, workload);
    const result = await attributePods(
      definition,
      tree,
      [
        podNamed('leader-0', true, { role: 'leader' }),
        podNamed('worker-0', true, { role: 'worker' }),
        podNamed('worker-1', false, { role: 'worker' }),
        podNamed('stray', true, { role: 'sidecar' }),
      ],
      workload
    );

    expect(result.Pods.map(pod => [pod.Name, pod.Component, pod.InstanceKey, pod.Ready])).toEqual([
      ['leader-0', 'leader', null, true],
      ['worker-0', 'worker', null, true],
      ['worker-1', 'worker', null, false],
    ]);
    expect(result.Warnings).toEqual([]);
    expect(result.Unattributed.map(pod => pod.Name)).toEqual(['stray']);
    expect(result.Unattributed[0].Reason).not.toBe('');
    expect(result.Components.map(c => [c.Name, c.Ready, c.Total])).toEqual([
      ['duo', 2, 3],
      ['leader', 1, 1],
      ['worker', 1, 2],
    ]);
    expect(result.Components[2].Instances).toEqual([{ InstanceKey: null, Ready: 1, Total: 2 }]);
  });

  it('carries string instance keys across the boundary', async () => {
    const keyed = {
      apiVersion: 'run.ai/v1alpha1',
      kind: 'Karta',
      metadata: { name: 'keyed' },
      spec: {
        structureDefinition: {
          rootComponent: {
            name: 'keyed',
            kind: { group: 'example.com', version: 'v1', kind: 'Keyed' },
            statusDefinition: {
              phaseDefinition: { path: '.status.phase' },
              statusMappings: { running: [{ byPhase: 'running' }] },
            },
          },
          childComponents: [
            {
              name: 'service',
              ownerRef: 'keyed',
              instanceIdPath: '.spec.services | to_entries[] | .key',
              specDefinition: { podSpecPath: '.spec.services | .[] | .podSpec' },
              podSelector: {
                componentTypeSelector: { keyPath: '.metadata.labels["svc"]' },
                componentInstanceSelector: { idPath: '.metadata.labels["svc"]' },
              },
            },
          ],
        },
      },
    } as unknown as Karta;
    const podSpec = { containers: [{ name: 'main', image: 'busybox' }] };
    const keyedWorkload: Workload = {
      apiVersion: 'example.com/v1',
      kind: 'Keyed',
      metadata: { name: 'keyed-1', namespace: 'default', uid: 'uid-owner' },
      spec: { services: { api: { podSpec }, worker: { podSpec } } },
    };

    const tree = await buildTree(keyed, keyedWorkload);
    const result = await attributePods(
      keyed,
      tree,
      [
        podNamed('api-0', true, { svc: 'api' }),
        podNamed('worker-0', false, { svc: 'worker' }),
        podNamed('other-0', true, { svc: 'other' }),
      ],
      keyedWorkload
    );

    expect(result.Pods.map(pod => [pod.Name, pod.InstanceKey, pod.Ready])).toEqual([
      ['api-0', 'api', true],
      ['worker-0', 'worker', false],
    ]);
    expect(result.Unattributed.map(pod => pod.Name)).toEqual(['other-0']);
    const service = result.Components.find(c => c.Name === 'service');
    expect(service?.Instances).toEqual([
      { InstanceKey: 'api', Ready: 1, Total: 1 },
      { InstanceKey: 'worker', Ready: 0, Total: 1 },
    ]);
  });

  it('sends only the parts of the tree the engine reads, not the extracted pod specs', async () => {
    const tree = await buildTree(definition, workload);
    expect(JSON.stringify(tree)).toContain('ExtractedInstance');
    const karta = (
      globalThis as unknown as { karta: { attributePods: (...args: string[]) => unknown } }
    ).karta;
    const spy = vi.spyOn(karta, 'attributePods');

    const result = await attributePods(
      definition,
      tree,
      [podNamed('leader-0', true, { role: 'leader' })],
      workload
    );

    const sentTree = spy.mock.calls[0][1] as string;
    expect(sentTree).not.toContain('ExtractedInstance');
    expect(sentTree).toContain('"Name":"leader"');
    expect(result.Components.map(c => [c.Name, c.Total])).toEqual([
      ['duo', 1],
      ['leader', 1],
      ['worker', 0],
    ]);
    spy.mockRestore();
  });

  it('reads null lists in the tree as empty', async () => {
    const tree = await buildTree(definition, workload);
    const nulls = {
      Status: null,
      Children: [
        { ...tree.Children[0], Instances: null },
        { Name: 'worker', Instances: [{ InstanceKey: null, Children: null }] },
      ],
    } as unknown as WorkloadTree;

    await expect(attributePods(definition, nulls, [], workload)).resolves.toMatchObject({
      Pods: [],
    });
    await expect(
      attributePods(
        definition,
        { Status: null, Children: null } as unknown as WorkloadTree,
        [],
        workload
      )
    ).resolves.toMatchObject({ Pods: [] });
  });

  it('accepts pods with a phase and extra nested fields, and never counts a finished pod as ready', async () => {
    const tree = await buildTree(definition, workload);
    const finished: Pod = {
      metadata: {
        name: 'leader-0',
        namespace: 'default',
        labels: { role: 'leader' },
        uid: 'u-1',
        ownerReferences: [{ uid: 'uid-owner' }],
      },
      status: {
        phase: 'Succeeded',
        conditions: [{ type: 'Ready', status: 'True', reason: 'PodCompleted' }],
        podIP: '10.0.0.1',
      },
    };

    const result = await attributePods(definition, tree, [finished], workload);

    expect(result.Pods.map(pod => [pod.Name, pod.Phase, pod.Ready])).toEqual([
      ['leader-0', 'Succeeded', false],
    ]);
  });

  it('returns zero counts and empty arrays when there are no pods', async () => {
    const tree = await buildTree(definition, workload);
    const result = await attributePods(definition, tree, [], workload);

    expect(result.Pods).toEqual([]);
    expect(result.Unattributed).toEqual([]);
    expect(result.Components.map(c => [c.Name, c.Ready, c.Total])).toEqual([
      ['duo', 0, 0],
      ['leader', 0, 0],
      ['worker', 0, 0],
    ]);
  });

  describe('pods of other workloads', () => {
    // A definition without a pod selector gives every pod to the one pod-owning component.
    const bare = {
      apiVersion: 'run.ai/v1alpha1',
      kind: 'Karta',
      metadata: { name: 'bare' },
      spec: {
        structureDefinition: {
          rootComponent: {
            name: 'bare',
            kind: { group: 'example.com', version: 'v1', kind: 'Bare' },
            specDefinition: { podSpecPath: '.spec.template.spec' },
            statusDefinition: {
              phaseDefinition: { path: '.status.phase' },
              statusMappings: { running: [{ byPhase: 'running' }] },
            },
          },
        },
      },
    } as unknown as Karta;

    function bareWorkload(
      extra: Record<string, unknown>,
      metadata: Record<string, unknown> = {}
    ): Workload {
      return {
        apiVersion: 'example.com/v1',
        kind: 'Bare',
        metadata: { name: 'a', namespace: 'default', ...metadata },
        spec: {
          template: { spec: { containers: [{ name: 'main', image: 'busybox' }] } },
          ...extra,
        },
      };
    }

    async function attributedNames(
      workload: Workload,
      pods: Pod[],
      ownerUids: string[] = []
    ): Promise<string[]> {
      const tree = await buildTree(bare, workload);
      const result = await attributePods(bare, tree, pods, workload, ownerUids);
      return result.Pods.map(pod => pod.Name);
    }

    it('keeps only the pods the workload selector matches', async () => {
      const workload = bareWorkload({ selector: { matchLabels: { app: 'a' } } });

      expect(
        await attributedNames(workload, [
          podNamed('a-1', true, { app: 'a' }),
          podNamed('a-2', true, { app: 'a', extra: 'x' }),
          podNamed('b-1', true, { app: 'b' }),
          podNamed('none', true, {}),
        ])
      ).toEqual(['a-1', 'a-2']);
    });

    it('also keeps a pod owned by a listed uid when the selector does not match it', async () => {
      const workload = bareWorkload({ selector: { matchLabels: { app: 'a' } } }, { uid: 'uid-a' });
      const viaChild = podNamed('via-child', true, { app: 'other' });
      viaChild.metadata.ownerReferences = [{ uid: 'uid-child' }];
      const direct = podNamed('direct', true, { app: 'other' });
      direct.metadata.ownerReferences = [{ uid: 'uid-a' }];
      const foreign = podNamed('foreign', true, { app: 'other' });
      foreign.metadata.ownerReferences = [{ uid: 'uid-foreign' }];
      const pods = [viaChild, direct, foreign, podNamed('a-1', true, { app: 'a' })];

      expect(await attributedNames(workload, pods, ['uid-child'])).toEqual([
        'via-child',
        'direct',
        'a-1',
      ]);
      expect(await attributedNames(workload, pods)).toEqual(['direct', 'a-1']);
    });

    it('honors match expressions in the selector', async () => {
      const workload = bareWorkload({
        selector: {
          matchExpressions: [
            { key: 'tier', operator: 'In', values: ['web', 'api'] },
            { key: 'canary', operator: 'DoesNotExist' },
          ],
        },
      });

      expect(
        await attributedNames(workload, [
          podNamed('web', true, { tier: 'web' }),
          podNamed('db', true, { tier: 'db' }),
          podNamed('web-canary', true, { tier: 'web', canary: 'true' }),
        ])
      ).toEqual(['web']);
    });

    it('reads a flat selector as match labels', async () => {
      const workload = bareWorkload({ selector: { app: 'a' } });

      expect(
        await attributedNames(workload, [
          podNamed('a-1', true, { app: 'a' }),
          podNamed('b-1', true, { app: 'b' }),
          podNamed('none', true, {}),
        ])
      ).toEqual(['a-1']);
    });

    it('does not read inherited object properties as labels', async () => {
      const exists = bareWorkload({
        selector: { matchExpressions: [{ key: 'constructor', operator: 'Exists' }] },
      });
      const absent = bareWorkload({
        selector: { matchExpressions: [{ key: 'constructor', operator: 'DoesNotExist' }] },
      });
      const pods = [podNamed('without', true, {}), podNamed('with', true, { constructor: 'x' })];

      expect(await attributedNames(exists, pods)).toEqual(['with']);
      expect(await attributedNames(absent, pods)).toEqual(['without']);
    });

    it('drops every pod when the workload has neither a selector nor a uid', async () => {
      const workload = bareWorkload({});

      expect(await attributedNames(workload, [podNamed('p', true, {})])).toEqual([]);
    });

    it('drops pods of other namespaces', async () => {
      const workload = bareWorkload({ selector: { matchLabels: { app: 'a' } } });
      const elsewhere = podNamed('a-1', true, { app: 'a' });
      elsewhere.metadata.namespace = 'other';

      expect(await attributedNames(workload, [elsewhere])).toEqual([]);
    });

    it('uses the owner reference when the workload has no selector', async () => {
      const workload = bareWorkload({}, { uid: 'uid-a' });
      const owned = podNamed('owned', true, {});
      owned.metadata.ownerReferences = [{ uid: 'uid-a' }];
      const foreign = podNamed('foreign', true, {});
      foreign.metadata.ownerReferences = [{ uid: 'uid-b' }];

      expect(
        await attributedNames(workload, [owned, foreign, podNamed('orphan', true, {})])
      ).toEqual(['owned']);
    });

    it('counts only the pods of a catalog Deployment among pods of another workload', async () => {
      const catalog = await listCatalog();
      const deployment = catalog.find(k => k.metadata?.name === 'apps-deployment-v1') as Karta;
      const workload: Workload = {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: { name: 'a', namespace: 'default', uid: 'uid-deploy-a' },
        spec: {
          replicas: 2,
          selector: { matchLabels: { app: 'a' } },
          template: {
            metadata: { labels: { app: 'a' } },
            spec: { containers: [{ name: 'main', image: 'busybox' }] },
          },
        },
      };
      // Pods of a Deployment are owned by its ReplicaSet, never by the Deployment itself.
      const owned = (name: string, app: string): Pod => {
        const pod = podNamed(name, true, { app });
        pod.metadata.ownerReferences = [{ uid: `uid-rs-${app}`, controller: true }];
        return pod;
      };
      const pods = [
        owned('a-1', 'a'),
        owned('a-2', 'a'),
        ...['b-1', 'b-2', 'b-3', 'b-4', 'b-5'].map(name => owned(name, 'b')),
      ];

      const tree = await buildTree(deployment, workload);
      const result = await attributePods(deployment, tree, pods, workload, ['uid-rs-a']);

      expect(result.Pods.map(pod => [pod.Name, pod.Component])).toEqual([
        ['a-1', 'deployment'],
        ['a-2', 'deployment'],
      ]);
      expect(result.Unattributed).toEqual([]);
      expect(result.Components.map(c => [c.Name, c.Ready, c.Total])).toEqual([
        ['deployment', 2, 2],
        ['replicaset', 0, 0],
      ]);
    });

    it('drops a pod that matches the selector but is run by another controller', async () => {
      const workload = bareWorkload(
        { selector: { matchLabels: { app: 'web' } } },
        { uid: 'uid-web' }
      );
      const owned = (name: string, ownerUid: string, controller: boolean): Pod => {
        const pod = podNamed(name, true, { app: 'web' });
        pod.metadata.ownerReferences = [{ uid: ownerUid, controller }];
        return pod;
      };
      const pods = [
        owned('web-1', 'uid-rs', true),
        owned('hook', 'uid-job', true),
        owned('viewer', 'uid-other', false),
        podNamed('loose', true, { app: 'web' }),
      ];

      expect(await attributedNames(workload, pods, ['uid-rs'])).toEqual([
        'web-1',
        'viewer',
        'loose',
      ]);
      expect(await attributedNames(workload, pods)).toEqual(['viewer', 'loose']);
    });

    it('drops a pod owned through an intermediate object unless its uid is listed', async () => {
      const workload = bareWorkload({}, { uid: 'uid-a' });
      const viaReplicaSet = podNamed('via-rs', true, {});
      viaReplicaSet.metadata.ownerReferences = [{ uid: 'uid-rs' }];

      expect(await attributedNames(workload, [viaReplicaSet])).toEqual([]);
      expect(await attributedNames(workload, [viaReplicaSet], ['uid-rs'])).toEqual(['via-rs']);
    });

    it.each([
      ['a label query string', 'app=foo'],
      ['null', null],
      ['an array', ['app']],
      ['flat with a non-string value', { app: 5 }],
      ['match labels that is a string', { matchLabels: 'app=foo' }],
      ['match expressions that is not an array', { matchExpressions: 5 }],
      ['an expression without a key', { matchExpressions: [{ operator: 'Exists' }] }],
      ['empty', {}],
      ['empty match labels', { matchLabels: {} }],
      ['empty match expressions', { matchExpressions: [] }],
      [
        'an unknown operator',
        { matchExpressions: [{ key: 'app', operator: 'Equals', values: ['foo'] }] },
      ],
      ['an In expression without values', { matchExpressions: [{ key: 'app', operator: 'In' }] }],
      [
        'an Exists expression with values',
        { matchExpressions: [{ key: 'app', operator: 'Exists', values: ['foo'] }] },
      ],
      [
        'expression values that is not an array',
        { matchExpressions: [{ key: 'app', operator: 'In', values: 5 }] },
      ],
    ])('falls back to the owner check when spec.selector is %s', async (_label, selector) => {
      const workload = bareWorkload({ selector }, { uid: 'uid-a' });
      const owned = podNamed('owned', true, { app: 'foo' });
      owned.metadata.ownerReferences = [{ uid: 'uid-a' }];

      expect(await attributedNames(workload, [owned, podNamed('foreign', true, {})])).toEqual([
        'owned',
      ]);
    });

    it('reads null fields of a selector as absent', async () => {
      const workload = bareWorkload({
        selector: {
          matchLabels: null,
          matchExpressions: [{ key: 'app', operator: 'Exists', values: null }],
        },
      });

      expect(
        await attributedNames(workload, [
          podNamed('a-1', true, { app: 'a' }),
          podNamed('none', true, {}),
        ])
      ).toEqual(['a-1']);
    });

    it('counts the pods of a catalog CronJob through the uids of its Jobs', async () => {
      const catalog = await listCatalog();
      const cronjob = catalog.find(k => k.metadata?.name === 'batch-cronjob-v1') as Karta;
      const workload: Workload = {
        apiVersion: 'batch/v1',
        kind: 'CronJob',
        metadata: { name: 'nightly', namespace: 'default', uid: 'uid-cron' },
        spec: {
          jobTemplate: {
            spec: { template: { spec: { containers: [{ name: 'main', image: 'busybox' }] } } },
          },
        },
      };
      const ownedBy = (name: string, jobUid: string): Pod => {
        const pod = podNamed(name, true, {});
        pod.metadata.ownerReferences = [{ uid: jobUid }];
        return pod;
      };
      const pods = [ownedBy('nightly-1-x', 'uid-job-1'), ownedBy('other-1-x', 'uid-job-other')];

      const tree = await buildTree(cronjob, workload);
      const without = await attributePods(cronjob, tree, pods, workload);
      const withJobs = await attributePods(cronjob, tree, pods, workload, ['uid-job-1']);

      expect(without.Pods).toEqual([]);
      expect(withJobs.Pods.map(pod => [pod.Name, pod.Component])).toEqual([
        ['nightly-1-x', 'cronjob'],
      ]);
      expect(withJobs.Components.find(c => c.Name === 'cronjob')).toMatchObject({
        Ready: 1,
        Total: 1,
      });
    });

    it('counts the pods of a catalog JobSet through the uids of its Jobs', async () => {
      const catalog = await listCatalog();
      const jobset = catalog.find(
        k => k.metadata?.name === 'jobset-x-k8s-io-jobset-v1alpha2'
      ) as Karta;
      const workload: Workload = {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: { name: 'train', namespace: 'default', uid: 'uid-jobset' },
        spec: {
          replicatedJobs: [
            {
              name: 'workers',
              replicas: 1,
              template: {
                spec: {
                  parallelism: 1,
                  template: { spec: { containers: [{ name: 'main', image: 'busybox' }] } },
                },
              },
            },
          ],
        },
      };
      const pod = podNamed('train-workers-0-0', true, {
        'jobset.sigs.k8s.io/replicatedjob-name': 'workers',
      });
      pod.metadata.ownerReferences = [{ uid: 'uid-job-0' }];

      const tree = await buildTree(jobset, workload);
      const result = await attributePods(jobset, tree, [pod], workload, ['uid-job-0']);

      expect(result.Pods.map(p => [p.Name, p.Component, p.InstanceKey])).toEqual([
        ['train-workers-0-0', 'replicatedjob', 'workers'],
      ]);
      expect(result.Components.find(c => c.Name === 'jobset')).toMatchObject({
        Ready: 1,
        Total: 1,
      });
    });

    it('keeps only the pod itself for a Pod workload', async () => {
      const catalog = await listCatalog();
      const podDefinition = catalog.find(
        k => k.spec?.structureDefinition?.rootComponent?.kind?.kind === 'Pod'
      ) as Karta;
      const workload = podFixture('Running');
      const pod = podNamed('contract-pod', true, {});
      const tree = await buildTree(podDefinition, workload);

      const result = await attributePods(
        podDefinition,
        tree,
        [pod, podNamed('sibling', true, {})],
        workload
      );

      expect(result.Pods.map(p => p.Name)).toEqual(['contract-pod']);
    });
  });

  it('rejects with the real Go error for an invalid definition', async () => {
    await expect(
      attributePods({} as Karta, { Status: null, Children: [] }, [], workload)
    ).rejects.toThrow(/invalid karta/);
  });
});
