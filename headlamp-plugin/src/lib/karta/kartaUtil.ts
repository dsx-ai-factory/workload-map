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
type Labels = Record<string, string>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLabels(value: unknown): value is Labels {
  return isRecord(value) && Object.values(value).every(item => typeof item === 'string');
}

function isLabelExpression(value: unknown): value is LabelExpression {
  return (
    isRecord(value) &&
    typeof value.key === 'string' &&
    typeof value.operator === 'string' &&
    (value.values === undefined ||
      (Array.isArray(value.values) && value.values.every(item => typeof item === 'string')))
  );
}

// spec.selector comes from any CRD, so its shape is checked and not assumed. It is
// a label selector, or a flat map of match labels as a ReplicationController has.
// Anything else, such as a query string, is not a label selector.
function toLabelSelector(value: unknown): LabelSelector | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if ('matchLabels' in value || 'matchExpressions' in value) {
    const { matchLabels, matchExpressions } = value;
    const validLabels = matchLabels === undefined || isLabels(matchLabels);
    const validExpressions =
      matchExpressions === undefined ||
      (Array.isArray(matchExpressions) && matchExpressions.every(isLabelExpression));
    return validLabels && validExpressions ? (value as LabelSelector) : undefined;
  }
  return isLabels(value) ? { matchLabels: value } : undefined;
}

// Own properties only: an inherited name such as "constructor" is not a label.
function hasLabel(labels: Labels, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(labels, key);
}

// Whether the pod has the label and its value is one of the listed ones.
function hasLabelValueIn(labels: Labels, key: string, values: string[] = []): boolean {
  return hasLabel(labels, key) && values.includes(labels[key]);
}

function matchesExpression(labels: Labels, { key, operator, values }: LabelExpression): boolean {
  switch (operator) {
    case 'In':
      return hasLabelValueIn(labels, key, values);
    case 'NotIn':
      return !hasLabelValueIn(labels, key, values);
    case 'Exists':
      return hasLabel(labels, key);
    case 'DoesNotExist':
      return !hasLabel(labels, key);
    default:
      return false;
  }
}

function matchesSelector(
  labels: Labels,
  { matchLabels, matchExpressions }: LabelSelector
): boolean {
  const labelsMatch = Object.entries(matchLabels ?? {}).every(
    ([key, value]) => hasLabel(labels, key) && labels[key] === value
  );
  const expressionsMatch = (matchExpressions ?? []).every(expression =>
    matchesExpression(labels, expression)
  );
  return labelsMatch && expressionsMatch;
}

// Whether a pod belongs to the workload. The engine gives every pod to the
// single pod-owning component of a definition that has no pod selector, so a
// pod of another workload would be counted. The workload's own spec.selector
// decides when it is a label selector. Otherwise a pod must be owned by the
// workload or by one of ownerUids, the objects the workload creates that own
// pods in turn (Jobs, ReplicaSets and the like). Without either there is no
// membership evidence, so no pod belongs to the workload.
function belongsToWorkload(workload: Workload, pod: Pod, ownerUids: string[]): boolean {
  const { name, namespace, uid } = workload.metadata;
  if (workload.kind === 'Pod') {
    return pod.metadata.name === name && pod.metadata.namespace === namespace;
  }
  if (namespace !== undefined && pod.metadata.namespace !== namespace) {
    return false;
  }

  const selector = toLabelSelector((workload.spec as { selector?: unknown } | undefined)?.selector);
  if (selector !== undefined) {
    return matchesSelector(pod.metadata.labels ?? {}, selector);
  }

  const owners = (pod.metadata.ownerReferences ?? []) as { uid?: string }[];
  return owners.some(
    owner => owner.uid !== undefined && (owner.uid === uid || ownerUids.includes(owner.uid))
  );
}

// pods is plain pod JSON. For Headlamp pods, pass pods.map(pod => pod.jsonData).
// Pods that do not belong to the workload are dropped before the engine sees
// them, so the list may hold any pods of the namespace. Pods of the workload
// that match no component selector come back as unattributed.
//
// A workload without a label selector keeps only the pods it owns directly,
// plus those owned by one of ownerUids. A caller that lists the Jobs or
// ReplicaSets of a JobSet, CronJob or similar passes their uids here.
export async function attributePods(
  definition: Karta,
  tree: WorkloadTree,
  pods: Pod[],
  workload: Workload,
  ownerUids: string[] = []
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
      JSON.stringify(pods.filter(pod => belongsToWorkload(workload, pod, ownerUids)))
    ),
    { Pods: [], Unattributed: [], Components: [] }
  );
}

export async function listCatalog(): Promise<Karta[]> {
  const karta = await getKartaWasm();
  return unwrap(karta.listCatalog(), []);
}
