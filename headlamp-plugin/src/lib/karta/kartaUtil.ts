// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Envelope, getKartaWasm } from './karta';
import {
  ComponentNode,
  Karta,
  Pod,
  PodAttribution,
  Workload,
  WorkloadTree,
} from './karta.types';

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

// pods is plain pod JSON. For Headlamp pods, pass pods.map(pod => pod.jsonData).
// Pods that match no component selector come back as unattributed, so the list
// may hold pods of other workloads.
export async function attributePods(
  definition: Karta,
  tree: WorkloadTree,
  pods: Pod[]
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
      JSON.stringify(pods)
    ),
    { Pods: [], Unattributed: [], Components: [] }
  );
}

export async function listCatalog(): Promise<Karta[]> {
  const karta = await getKartaWasm();
  return unwrap(karta.listCatalog(), []);
}
