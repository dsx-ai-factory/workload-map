// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Envelope, getKartaWasm } from './karta';
import { ComponentNode, Karta, Pod, PodAttribution, Workload, WorkloadTree } from './karta.types';

function unwrap<T>(envelope: Envelope, fallback: T): T {
  if (envelope.error !== null) {
    throw new Error(envelope.error);
  }
  if (envelope.data === null) {
    return fallback;
  }
  return JSON.parse(envelope.data) as T;
}

export async function buildTree(definition: Karta, workload: Workload): Promise<WorkloadTree> {
  const karta = await getKartaWasm();
  return unwrap(karta.buildTree(JSON.stringify(definition), JSON.stringify(workload)), {
    Status: null,
    Children: [],
  });
}

// evaluatePhases reads the phases off the tree today. It stays its own
// function so a caller asking only for status does not depend on how the
// status is reached, and a cheaper path replaces only this body.
export async function evaluatePhases(definition: Karta, workload: Workload): Promise<string[]> {
  const tree = await buildTree(definition, workload);
  return tree.Status?.Phases ?? [];
}

type LabelExpression = { key: string; operator: string; values?: string[] };
type LabelSelector = { matchLabels?: Record<string, string>; matchExpressions?: LabelExpression[] };

// Whether a pod belongs to the workload. The engine gives every pod to the
// single pod-owning component of a definition that has no pod selector, so a
// pod of another workload would be counted. The workload's own spec.selector
// decides when it has one (Deployment, StatefulSet, Job). Otherwise a pod must
// name the workload as an owner. A workload with neither is not filtered.
function belongsToWorkload(workload: Workload, pod: Pod): boolean {
  const { name, namespace, uid } = workload.metadata;
  if (workload.kind === 'Pod') {
    return pod.metadata.name === name && pod.metadata.namespace === namespace;
  }
  if (namespace !== undefined && pod.metadata.namespace !== namespace) {
    return false;
  }

  const selector = (workload.spec as { selector?: LabelSelector } | undefined)?.selector;
  if (selector !== undefined) {
    const labels = pod.metadata.labels ?? {};
    const matchesLabels = Object.entries(selector.matchLabels ?? {}).every(
      ([key, value]) => labels[key] === value
    );
    const matchesExpressions = (selector.matchExpressions ?? []).every(
      ({ key, operator, values }) => {
        switch (operator) {
          case 'In':
            return key in labels && (values ?? []).includes(labels[key]);
          case 'NotIn':
            return !(key in labels) || !(values ?? []).includes(labels[key]);
          case 'Exists':
            return key in labels;
          case 'DoesNotExist':
            return !(key in labels);
          default:
            return false;
        }
      }
    );
    return matchesLabels && matchesExpressions;
  }

  if (uid === undefined) {
    return true;
  }
  const owners = (pod.metadata.ownerReferences ?? []) as { uid?: string }[];
  return owners.some(owner => owner.uid === uid);
}

// pods is plain pod JSON. For Headlamp pods, pass pods.map(pod => pod.jsonData).
// Pods that do not belong to the workload are dropped before the engine sees
// them, so the list may hold any pods of the namespace. Pods of the workload
// that match no component selector come back as unattributed.
export async function attributePods(
  definition: Karta,
  tree: WorkloadTree,
  pods: Pod[],
  workload: Workload
): Promise<PodAttribution> {
  const karta = await getKartaWasm();

  // The engine reads only component names, instance keys and the hierarchy.
  // The extracted pod specs would be serialized and parsed again on every pod update.
  const slim = (nodes: ComponentNode[]): unknown[] =>
    nodes.map(node => ({
      Name: node.Name,
      Instances: node.Instances.map(instance => ({
        InstanceKey: instance.InstanceKey,
        Children: slim(instance.Children),
      })),
    }));

  return unwrap(
    karta.attributePods(
      JSON.stringify(definition),
      JSON.stringify({ Children: slim(tree.Children) }),
      JSON.stringify(pods.filter(pod => belongsToWorkload(workload, pod)))
    ),
    { Pods: [], Unattributed: [], Components: [] }
  );
}

export async function listCatalog(): Promise<Karta[]> {
  const karta = await getKartaWasm();
  return unwrap(karta.listCatalog(), []);
}
