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

import type { Karta, Owner, Pod, Workload, WorkloadTree } from './karta.types';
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
      workload,
      []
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
      keyedWorkload,
      []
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
      workload,
      []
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

    await expect(attributePods(definition, nulls, [], workload, [])).resolves.toMatchObject({
      Pods: [],
    });
    await expect(
      attributePods(
        definition,
        { Status: null, Children: null } as unknown as WorkloadTree,
        [],
        workload,
        []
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

    const result = await attributePods(definition, tree, [finished], workload, []);

    expect(result.Pods.map(pod => [pod.Name, pod.Phase, pod.Ready])).toEqual([
      ['leader-0', 'Succeeded', false],
    ]);
  });

  it('returns zero counts and empty arrays when there are no pods', async () => {
    const tree = await buildTree(definition, workload);
    const result = await attributePods(definition, tree, [], workload, []);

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
          // The kind the workload creates below itself, as a Deployment declares its ReplicaSet.
          childComponents: [
            {
              name: 'replicaset',
              ownerRef: 'bare',
              kind: { group: 'apps', version: 'v1', kind: 'ReplicaSet' },
            },
          ],
        },
      },
    } as unknown as Karta;

    const bareWorkload: Workload = {
      apiVersion: 'example.com/v1',
      kind: 'Bare',
      metadata: { name: 'a', namespace: 'default', uid: 'uid-a' },
      spec: { template: { spec: { containers: [{ name: 'main', image: 'busybox' }] } } },
    };

    async function attributedNames(pods: Pod[], owners: Owner[] = []): Promise<string[]> {
      const tree = await buildTree(bare, bareWorkload);
      const result = await attributePods(bare, tree, pods, bareWorkload, owners);
      return result.Pods.map(pod => pod.Name);
    }

    async function warningsFor(pods: Pod[], owners: Owner[] = []): Promise<string[]> {
      const tree = await buildTree(bare, bareWorkload);
      const result = await attributePods(bare, tree, pods, bareWorkload, owners);
      return result.Warnings;
    }

    // refs are [uid, controller] pairs.
    function ownedBy(name: string, ...refs: [string, boolean][]): Pod {
      const pod = podNamed(name, true, {});
      pod.metadata.ownerReferences = refs.map(([uid, controller]) => ({ uid, controller }));
      return pod;
    }

    function owner(uid: string, ...refs: [string, boolean][]): Owner {
      return {
        metadata: { uid, ownerReferences: refs.map(([u, controller]) => ({ uid: u, controller })) },
      };
    }

    it('keeps the pods the workload owns directly and drops the rest', async () => {
      const loose = podNamed('loose', true, {});
      loose.metadata.ownerReferences = undefined;
      const pods = [ownedBy('mine', ['uid-a', true]), ownedBy('theirs', ['uid-b', true]), loose];

      expect(await attributedNames(pods)).toEqual(['mine']);
    });

    it('keeps a pod the workload owns without controlling it, whatever its labels', async () => {
      const shared = ownedBy('shared', ['uid-a', false], ['uid-x', true]);
      shared.metadata.labels = { app: 'other' };

      expect(await attributedNames([shared])).toEqual(['shared']);
    });

    it('follows the controller chain through the owners it is given', async () => {
      const pods = [ownedBy('a-1', ['uid-rs-a', true]), ownedBy('b-1', ['uid-rs-b', true])];
      const owners = [owner('uid-rs-a', ['uid-a', true]), owner('uid-rs-b', ['uid-b', true])];

      expect(await attributedNames(pods, owners)).toEqual(['a-1']);
    });

    it('follows only the controller reference up the chain', async () => {
      const pod = ownedBy('p', ['uid-side', false], ['uid-main', true]);
      const owners = [owner('uid-side', ['uid-a', true]), owner('uid-main', ['uid-other', true])];

      expect(await attributedNames([pod], owners)).toEqual([]);
    });

    it('drops a pod whose owner is not among the given owners', async () => {
      expect(await attributedNames([ownedBy('a-1', ['uid-rs-a', true])])).toEqual([]);
    });

    // A pod controlled by a ReplicaSet, the kind the bare definition declares.
    function replicaSetPod(name: string, uid: string, rsName?: string): Pod {
      const pod = podNamed(name, true, {});
      pod.metadata.ownerReferences = [
        { apiVersion: 'apps/v1', kind: 'ReplicaSet', name: rsName, uid, controller: true },
      ];
      return pod;
    }

    const warning = (count: number, cause: string, names: string): string =>
      `could not tell whether ${count} pod(s) belong to this workload, ` +
      `so pod counts may be low: ${cause} is not among the given owners: ${names}`;

    it('warns about a pod whose declared owner kind is not among the given owners', async () => {
      expect(await warningsFor([replicaSetPod('a-1', 'uid-rs-a', 'rs-a')])).toEqual([
        warning(1, 'ReplicaSet rs-a', 'a-1'),
      ]);
    });

    it('names the owner by uid when the reference has no name', async () => {
      expect(await warningsFor([replicaSetPod('a-1', 'uid-rs-a')])).toEqual([
        warning(1, 'ReplicaSet uid-rs-a', 'a-1'),
      ]);
    });

    it('groups the pods of one missing owner into one warning and lists only the first three', async () => {
      const pods = ['p-1', 'p-2', 'p-3', 'p-4', 'p-5'].map(name =>
        replicaSetPod(name, 'uid-rs-a', 'rs-a')
      );

      expect(await warningsFor(pods)).toEqual([
        warning(5, 'ReplicaSet rs-a', 'p-1, p-2, p-3 and 2 more'),
      ]);
    });

    it('gives each cause its own warning', async () => {
      const pods = [
        replicaSetPod('a-1', 'uid-rs-a', 'rs-a'),
        replicaSetPod('b-1', 'uid-rs-b', 'rs-b'),
      ];

      expect(await warningsFor(pods)).toEqual([
        warning(1, 'ReplicaSet rs-a', 'a-1'),
        warning(1, 'ReplicaSet rs-b', 'b-1'),
      ]);
    });

    it('does not warn about an owner kind the definition does not declare', async () => {
      const other = podNamed('other-1', true, {});
      other.metadata.ownerReferences = [
        { apiVersion: 'apps/v1', kind: 'StatefulSet', name: 'db', uid: 'uid-db', controller: true },
      ];
      const noKind = ownedBy('plain-1', ['uid-mystery', true]);
      // Same kind name in another group is a different kind.
      const otherGroup = podNamed('crd-1', true, {});
      otherGroup.metadata.ownerReferences = [
        { apiVersion: 'example.com/v1', kind: 'ReplicaSet', uid: 'uid-x', controller: true },
      ];

      expect(await warningsFor([other, noKind, otherGroup])).toEqual([]);
    });

    it('does not warn when the missing link is the top of another workload', async () => {
      // rs-b is given, but the Deployment above it is another workload and is not.
      const foreign = replicaSetPod('b-1', 'uid-rs-b', 'rs-b');
      const rsB: Owner = {
        metadata: {
          uid: 'uid-rs-b',
          ownerReferences: [
            { apiVersion: 'apps/v1', kind: 'Deployment', uid: 'uid-deploy-b', controller: true },
          ],
        },
      };

      expect(await warningsFor([foreign], [rsB])).toEqual([]);
    });

    it('warns about a chain that runs past the depth limit, including a cycle', async () => {
      const loop = ownedBy('loop', ['uid-x', true]);
      const cycle = [owner('uid-x', ['uid-y', true]), owner('uid-y', ['uid-x', true])];

      expect(await warningsFor([loop], cycle)).toEqual([
        'could not tell whether 1 pod(s) belong to this workload, so pod counts may be low: ' +
          'owner chain longer than 10 links: loop',
      ]);
    });

    it('does not warn when the chain is settled, whichever way it settles', async () => {
      const elsewhere = ownedBy('elsewhere', ['uid-a', true]);
      elsewhere.metadata.namespace = 'other';
      const loose = podNamed('loose', true, {});
      loose.metadata.ownerReferences = undefined;
      const pods = [
        ownedBy('mine', ['uid-a', true]),
        ownedBy('via-rs', ['uid-rs-a', true]),
        ownedBy('foreign', ['uid-rs-b', true]),
        ownedBy('side', ['uid-a', false], ['uid-x', true]),
        ownedBy('uncontrolled', ['uid-z', false]),
        loose,
        elsewhere,
      ];
      const owners = [owner('uid-rs-a', ['uid-a', true]), owner('uid-rs-b', ['uid-b', true])];

      expect(await warningsFor(pods, owners)).toEqual([]);
    });

    it('drops a pod run by another controller even when its labels match the workload', async () => {
      const hook = ownedBy('web-migrate-x', ['uid-job', true]);
      hook.metadata.labels = { app: 'web' };

      expect(await attributedNames([hook], [owner('uid-job', ['uid-other', true])])).toEqual([]);
    });

    it('climbs through a leader pod that is itself one of the pods', async () => {
      // LeaderWorkerSet: worker pod, worker StatefulSet, leader pod, leader StatefulSet, workload.
      const leader = ownedBy('leader-0', ['uid-sts-leader', true]);
      leader.metadata.uid = 'uid-leader-0';
      const worker = ownedBy('leader-0-1', ['uid-sts-worker', true]);
      const owners = [
        owner('uid-sts-leader', ['uid-a', true]),
        owner('uid-sts-worker', ['uid-leader-0', true]),
      ];

      expect(await attributedNames([leader, worker], owners)).toEqual(['leader-0', 'leader-0-1']);
    });

    it('stops climbing after ten links and on a cycle', async () => {
      const chain = (links: number): Owner[] =>
        Array.from({ length: links }, (_, i) =>
          owner(`uid-o${i + 1}`, [i + 1 === links ? 'uid-a' : `uid-o${i + 2}`, true])
        );
      const deep = ownedBy('deep', ['uid-o1', true]);
      const loop = ownedBy('loop', ['uid-x', true]);
      const cycle = [owner('uid-x', ['uid-y', true]), owner('uid-y', ['uid-x', true])];

      expect(await attributedNames([deep], chain(10))).toEqual(['deep']);
      expect(await attributedNames([deep], chain(11))).toEqual([]);
      expect(await attributedNames([loop], cycle)).toEqual([]);
    });

    it('drops pods of other namespaces', async () => {
      const elsewhere = ownedBy('elsewhere', ['uid-a', true]);
      elsewhere.metadata.namespace = 'other';

      expect(await attributedNames([elsewhere, ownedBy('here', ['uid-a', true])])).toEqual([
        'here',
      ]);
    });

    it('drops every pod when the workload has no uid', async () => {
      const noUid: Workload = { ...bareWorkload, metadata: { name: 'a', namespace: 'default' } };
      const tree = await buildTree(bare, noUid);
      const result = await attributePods(bare, tree, [ownedBy('p', ['uid-a', true])], noUid, []);
      const empty = await attributePods(bare, tree, [], noUid, []);

      expect(result.Pods).toEqual([]);
      expect(result.Warnings).toEqual(['workload has no uid, so no pod could be matched to it']);
      expect(empty.Warnings).toEqual([]);
    });

    it('counts only the pods of a catalog Deployment through its ReplicaSets', async () => {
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
      const pods = [
        ownedBy('a-1', ['uid-rs-a', true]),
        ownedBy('a-2', ['uid-rs-a', true]),
        ...['b-1', 'b-2', 'b-3', 'b-4', 'b-5'].map(name => ownedBy(name, ['uid-rs-b', true])),
      ];
      const owners = [
        owner('uid-rs-a', ['uid-deploy-a', true]),
        owner('uid-rs-b', ['uid-deploy-b', true]),
      ];

      const tree = await buildTree(deployment, workload);
      const result = await attributePods(deployment, tree, pods, workload, owners);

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

    it('counts the pods of a catalog CronJob through its Jobs', async () => {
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
      const pods = [
        ownedBy('nightly-1-x', ['uid-job-1', true]),
        ownedBy('other-1-x', ['uid-job-other', true]),
      ];
      const owners = [
        owner('uid-job-1', ['uid-cron', true]),
        owner('uid-job-other', ['uid-x', true]),
      ];

      const tree = await buildTree(cronjob, workload);
      const withoutJobs = await attributePods(cronjob, tree, pods, workload, []);
      const result = await attributePods(cronjob, tree, pods, workload, owners);

      expect(withoutJobs.Pods).toEqual([]);
      expect(result.Pods.map(pod => [pod.Name, pod.Component])).toEqual([
        ['nightly-1-x', 'cronjob'],
      ]);
      expect(result.Components.find(c => c.Name === 'cronjob')).toMatchObject({
        Ready: 1,
        Total: 1,
      });
    });

    it('counts the pods of a catalog JobSet through its Jobs', async () => {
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
      const pod = ownedBy('train-workers-0-0', ['uid-job-0', true]);
      pod.metadata.labels = { 'jobset.sigs.k8s.io/replicatedjob-name': 'workers' };

      const tree = await buildTree(jobset, workload);
      const result = await attributePods(jobset, tree, [pod], workload, [
        owner('uid-job-0', ['uid-jobset', true]),
      ]);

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
        workload,
        []
      );

      expect(result.Pods.map(p => p.Name)).toEqual(['contract-pod']);
    });
  });

  it('rejects with the real Go error for an invalid definition', async () => {
    await expect(
      attributePods({} as Karta, { Status: null, Children: [] }, [], workload, [])
    ).rejects.toThrow(/invalid karta/);
  });
});
