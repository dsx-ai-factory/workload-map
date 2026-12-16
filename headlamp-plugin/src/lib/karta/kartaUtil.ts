// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Envelope, getKartaWasm } from './karta';
import {
  ComponentNode,
  Karta,
  Owner,
  OwnerReference,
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

// The controller chain is climbed at most this many links, which also ends a
// cycle in malformed data. Real chains are two or three links.
const maxOwnerDepth = 10;

// What the climb could not settle: why a pod's owner chain ended before it
// reached the workload or ruled it out. Pods in this state are dropped, and the
// caller is told, so a low count has a visible cause.
type Membership = { belongs: boolean; unresolved?: string };

// Whether a pod belongs to the workload, decided the way the CLI does it: the
// pod's controller chain is climbed through owners until a link is owned by the
// workload. A selector is never read, because a Karta pod selector names a
// component type and not a workload. A pod with no controller, or one that is
// controlled by something else all the way up, does not belong. A chain that
// runs past the depth limit is reported as unresolved. So is a chain that stops
// at an owner missing from owners, but only when isDeclared says the
// definition expects that kind below the workload: the missing top of another
// workload's chain is no reason to warn.
function belongsToWorkload(
  workload: Workload,
  pod: Pod,
  owners: Map<string, Owner>,
  isDeclared: (ref: OwnerReference) => boolean
): Membership {
  const { name, namespace, uid } = workload.metadata;
  if (workload.kind === 'Pod') {
    return { belongs: pod.metadata.name === name && pod.metadata.namespace === namespace };
  }
  if (uid === undefined || (namespace !== undefined && pod.metadata.namespace !== namespace)) {
    return { belongs: false };
  }

  let refs = pod.metadata.ownerReferences ?? [];
  for (let depth = 0; depth <= maxOwnerDepth; depth++) {
    if (refs.some(ref => ref.uid === uid)) {
      return { belongs: true };
    }
    const controller = refs.find(ref => ref.controller === true);
    if (controller === undefined) {
      return { belongs: false };
    }
    const owner = controller.uid === undefined ? undefined : owners.get(controller.uid);
    if (owner === undefined) {
      if (!isDeclared(controller)) {
        return { belongs: false };
      }
      const owned = `${controller.kind ?? 'owner'} ${controller.name ?? controller.uid ?? ''}`;
      return { belongs: false, unresolved: `${owned.trim()} is not among the given owners` };
    }
    refs = owner.metadata.ownerReferences ?? [];
  }
  return { belongs: false, unresolved: `owner chain longer than ${maxOwnerDepth} links` };
}

// Whether a reference names a kind the definition declares below its root
// component, such as the ReplicaSet of a Deployment. The version is ignored.
function declaresKind(definition: Karta, ref: OwnerReference): boolean {
  const group = ref.apiVersion?.includes('/') ? ref.apiVersion.split('/')[0] : '';
  return (definition.spec?.structureDefinition?.childComponents ?? []).some(
    ({ kind }) =>
      kind !== undefined &&
      kind.kind === ref.kind &&
      (ref.apiVersion === undefined || (kind.group ?? '') === group)
  );
}

// One warning per cause, naming how many pods it left out and the first few.
function unresolvedWarnings(unresolved: Map<string, string[]>): string[] {
  const shown = 3;
  return [...unresolved].map(([cause, names]) => {
    const listed = names.slice(0, shown).join(', ');
    const more = names.length > shown ? ` and ${names.length - shown} more` : '';
    return (
      `could not tell whether ${names.length} pod(s) belong to this workload, ` +
      `so pod counts may be low: ${cause}: ${listed}${more}`
    );
  });
}

// pods is plain pod JSON. For Headlamp pods, pass pods.map(pod => pod.jsonData).
// Pods that do not belong to the workload are dropped before the engine sees
// them, so the list may hold any pods of the namespace. Pods of the workload
// that match no component selector come back as unattributed.
//
// owners are the objects between the workload and its pods: the ReplicaSets of
// a Deployment, the Jobs of a CronJob or JobSet, the StatefulSets of a
// LeaderWorkerSet, and the like. A pod is kept when its controller chain
// reaches the workload through them. Pass every object of those kinds in the
// namespace, as the CLI reads them, and an empty list for a workload that owns
// its pods directly. A pod in the pods list is also known as an owner, which
// covers a leader pod that controls other objects. A pod whose chain stops at
// an owner that is not in owners is dropped and named in Warnings, because a
// gone owner and a missing one cannot be told apart.
export async function attributePods(
  definition: Karta,
  tree: WorkloadTree,
  pods: Pod[],
  workload: Workload,
  owners: Owner[]
): Promise<PodAttribution> {
  const karta = await getKartaWasm();
  const ownersByUid = new Map<string, Owner>();
  for (const owner of [...pods, ...owners]) {
    if (owner.metadata.uid !== undefined) {
      ownersByUid.set(owner.metadata.uid, owner);
    }
  }

  // The engine reads only component names, instance keys and the hierarchy.
  // The extracted pod specs would be serialized and parsed again on every pod update.
  // A Go nil slice arrives as null, so every list is read as possibly null.
  const slim = (nodes: ComponentNode[] | null): unknown[] =>
    (nodes ?? []).map(node => ({
      Name: node.Name,
      Instances: (node.Instances ?? []).map(instance => ({
        InstanceKey: instance.InstanceKey,
        Children: slim(instance.Children),
      })),
    }));

  const members: Pod[] = [];
  const unresolved = new Map<string, string[]>();
  for (const pod of pods) {
    const membership = belongsToWorkload(workload, pod, ownersByUid, ref =>
      declaresKind(definition, ref)
    );
    if (membership.belongs) {
      members.push(pod);
    } else if (membership.unresolved !== undefined) {
      const names = unresolved.get(membership.unresolved) ?? [];
      names.push(pod.metadata.name);
      unresolved.set(membership.unresolved, names);
    }
  }

  const attribution = unwrap<PodAttribution>(
    karta.attributePods(
      JSON.stringify(definition),
      JSON.stringify({ Children: slim(tree.Children) }),
      JSON.stringify(members)
    ),
    { Pods: [], Unattributed: [], Components: [], Warnings: [] }
  );
  // A workload that has no uid yet, such as a preview before it is applied, can
  // own no pod, so every pod is dropped. Say so, or the empty result looks like
  // a workload without pods.
  if (workload.kind !== 'Pod' && workload.metadata.uid === undefined && pods.length > 0) {
    attribution.Warnings.push('workload has no uid, so no pod could be matched to it');
  }
  attribution.Warnings.push(...unresolvedWarnings(unresolved));
  return attribution;
}

export async function listCatalog(): Promise<Karta[]> {
  const karta = await getKartaWasm();
  return unwrap(karta.listCatalog(), []);
}
