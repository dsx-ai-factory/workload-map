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

// A field the API server leaves out can reach us as null once it is serialized.
function isAbsent(value: unknown): value is null | undefined {
  return value === undefined || value === null;
}

function isLabels(value: unknown): value is Labels {
  return isRecord(value) && Object.values(value).every(item => typeof item === 'string');
}

const expressionOperators = ['In', 'NotIn', 'Exists', 'DoesNotExist'];

// The shape Kubernetes accepts: In and NotIn need values, Exists and DoesNotExist none.
function isLabelExpression(value: unknown): value is LabelExpression {
  if (
    !isRecord(value) ||
    typeof value.key !== 'string' ||
    !expressionOperators.includes(value.operator as string)
  ) {
    return false;
  }
  const values = value.values;
  const valueList = Array.isArray(values) && values.every(item => typeof item === 'string');
  const needsValues = value.operator === 'In' || value.operator === 'NotIn';
  return needsValues
    ? valueList && values.length > 0
    : isAbsent(values) || (valueList && values.length === 0);
}

// spec.selector comes from any CRD, so its shape is checked and not assumed. It is
// a label selector, or a flat map of match labels as a ReplicationController has.
// Anything else, such as a query string, is not a label selector, and neither is a
// selector with no terms: it would match every pod, and it is no evidence of
// membership.
function toLabelSelector(value: unknown): LabelSelector | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  let selector: LabelSelector | undefined;
  if ('matchLabels' in value || 'matchExpressions' in value) {
    const { matchLabels, matchExpressions } = value;
    const validLabels = isAbsent(matchLabels) || isLabels(matchLabels);
    const validExpressions =
      isAbsent(matchExpressions) ||
      (Array.isArray(matchExpressions) && matchExpressions.every(isLabelExpression));
    selector = validLabels && validExpressions ? (value as LabelSelector) : undefined;
  } else if (isLabels(value)) {
    selector = { matchLabels: value };
  }

  const hasTerms =
    Object.keys(selector?.matchLabels ?? {}).length > 0 ||
    (selector?.matchExpressions ?? []).length > 0;
  return hasTerms ? selector : undefined;
}

// Own properties only: an inherited name such as "constructor" is not a label.
function hasLabel(labels: Labels, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(labels, key);
}

// Whether the pod has the label and its value is one of the listed ones.
function hasLabelValueIn(labels: Labels, key: string, values: string[]): boolean {
  return hasLabel(labels, key) && values.includes(labels[key]);
}

function matchesExpression(labels: Labels, { key, operator, values }: LabelExpression): boolean {
  switch (operator) {
    case 'In':
      return hasLabelValueIn(labels, key, values ?? []);
    case 'NotIn':
      return !hasLabelValueIn(labels, key, values ?? []);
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
// pod of another workload would be counted. A pod belongs when the workload's
// own spec.selector matches its labels and no other controller runs it, or when
// it is owned by the workload or by one of ownerUids, the objects the workload
// creates that own pods in turn (Jobs, ReplicaSets and the like). A controller
// that is neither the workload nor listed in ownerUids claims the pod for
// itself, as Kubernetes does before it adopts a pod. Without a selector match
// or an owner there is no membership evidence, so the pod does not belong.
function belongsToWorkload(workload: Workload, pod: Pod, ownerUids: string[]): boolean {
  const { name, namespace, uid } = workload.metadata;
  if (workload.kind === 'Pod') {
    return pod.metadata.name === name && pod.metadata.namespace === namespace;
  }
  if (namespace !== undefined && pod.metadata.namespace !== namespace) {
    return false;
  }

  const ownedByUs = (ownerUid?: string) =>
    ownerUid !== undefined && (ownerUid === uid || ownerUids.includes(ownerUid));
  const owners = pod.metadata.ownerReferences ?? [];
  const controller = owners.find(owner => owner.controller === true);

  const selector = toLabelSelector((workload.spec as { selector?: unknown } | undefined)?.selector);
  if (selector !== undefined && matchesSelector(pod.metadata.labels ?? {}, selector)) {
    return controller === undefined || ownedByUs(controller.uid);
  }
  return owners.some(owner => ownedByUs(owner.uid));
}

// pods is plain pod JSON. For Headlamp pods, pass pods.map(pod => pod.jsonData).
// Pods that do not belong to the workload are dropped before the engine sees
// them, so the list may hold any pods of the namespace. Pods of the workload
// that match no component selector come back as unattributed.
//
// A pod that its selector does not match is still kept when the workload owns
// it directly, or one of ownerUids does. A pod its selector matches is dropped
// when another controller runs it. A caller passes the uids of the objects the
// workload creates here: the ReplicaSets of a Deployment, the Jobs of a CronJob
// or JobSet, and the like.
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
  // A Go nil slice arrives as null, so every list is read as possibly null.
  const slim = (nodes: ComponentNode[] | null): unknown[] =>
    (nodes ?? []).map(node => ({
      Name: node.Name,
      Instances: (node.Instances ?? []).map(instance => ({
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
    { Pods: [], Unattributed: [], Components: [], Warnings: [] }
  );
}

export async function listCatalog(): Promise<Karta[]> {
  const karta = await getKartaWasm();
  return unwrap(karta.listCatalog(), []);
}
