// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import type {
  AttributedPod,
  ComponentNode,
  GroupVersionKind,
  PodAttribution,
  Scale,
  WorkloadTree,
} from '../lib/karta/karta.types';

export const ROOT_NODE_ID = 'root';

export type WorkloadMapNodeKind = 'root' | 'component' | 'instance' | 'pod' | 'more';

// Pods shown under one instance before the rest fold into a "+N more" node.
export const MAX_PODS_PER_INSTANCE = 8;

// A type alias and not an interface: the renderer asks node data for an index signature.
export type WorkloadMapNodeData = {
  kind: WorkloadMapNodeKind;
  label: string;
  // The second line: the namespace of the workload, or what a component or an
  // instance is.
  detail?: string;
  // The replica count, shown as a badge next to the label.
  count?: number;
  // Set on the root only: the phases of the whole workload.
  phases?: string[];
  statusError?: string;
  // Set on a component or an instance when pods are attributed: the pods that
  // are ready out of all of them, finished pods included.
  ready?: number;
  total?: number;
  // How many of those pods have finished (Succeeded), which are never ready and
  // are no fault of the component.
  finished?: number;
  // How many are Pending, so a card whose missing pods are all starting is not
  // read as degraded.
  pending?: number;
  // Set on a pod: its phase, which tells the colour of the card. On a card that
  // folds pods away: the phase of the worst of them.
  podPhase?: string;
  // Set on a pod whose label was shortened: the whole name.
  fullName?: string;
};

export interface WorkloadMapNode {
  id: string;
  data: WorkloadMapNodeData;
}

export interface WorkloadMapEdge {
  id: string;
  source: string;
  target: string;
}

export interface WorkloadMap {
  nodes: WorkloadMapNode[];
  edges: WorkloadMapEdge[];
  // Components that appear under several parent instances. Their pods are told
  // apart by component name and instance key only, so the same pods would show
  // under every parent. Neither counts nor pods are drawn for them.
  repeatedComponents: string[];
}

export interface WorkloadMapRoot {
  name: string;
  kind: string;
  // Absent for a workload that is not namespaced.
  namespace?: string;
  phases: string[];
  statusError?: string;
}

// The bounds a workload can scale between, such as "scale 8..32". Absent when
// it declares none: a fixed replica count is the badge's to show.
export function scaleRangeLabel(scale: Scale | null | undefined): string | undefined {
  if (scale?.minReplicas === undefined && scale?.maxReplicas === undefined) {
    return undefined;
  }
  // A bound that is not declared is not invented: the workload's own default
  // for it is not known here.
  if (scale.minReplicas === undefined) {
    return `max ${scale.maxReplicas}`;
  }
  return `scale ${scale.minReplicas}..${scale.maxReplicas ?? ''}`;
}

function kindLabel(kind: GroupVersionKind | null): string | undefined {
  if (!kind) {
    return undefined;
  }
  return `${kind.kind} · ${kind.group ? `${kind.group}/` : ''}${kind.version}`;
}

function instanceLabel(key: string | null, replicaKey: string | null): string {
  return [key, replicaKey].filter(Boolean).join(' / ');
}

// The order pods are listed in under an instance, worst first. A phase this does
// not know is ranked with Unknown.
const POD_PHASE_ORDER = ['Failed', 'Unknown', 'Pending', 'Succeeded', 'Running'];
const phaseRank = (phase: string) => {
  const rank = POD_PHASE_ORDER.indexOf(phase);
  return rank < 0 ? 1 : rank;
};

const joinLines = (...parts: (string | undefined)[]) =>
  parts.filter(Boolean).join(' · ') || undefined;

export interface WorkloadMapOptions {
  // Pods attributed to the tree. Without it the cards carry no pod counts.
  attribution?: PodAttribution;
  // Adds a card per pod under its instance. Off, only the counts show.
  showPods?: boolean;
  // The node of each pod, by namespace/name, for the card's second line.
  nodeNames?: Record<string, string>;
}

// The component and instance structure of a workload as a graph, top
// down: the workload, its components, their instances, then the child
// components of each instance. A component with one instance and no key to tell
// it by has nothing to show on the instance level, so the instance is folded
// into the component and the component takes its scale.
export function buildWorkloadMap(
  tree: WorkloadTree,
  root: WorkloadMapRoot,
  { attribution, showPods = false, nodeNames = {} }: WorkloadMapOptions = {}
): WorkloadMap {
  const nodes: WorkloadMapNode[] = [
    {
      id: ROOT_NODE_ID,
      data: {
        kind: 'root',
        label: `${root.kind} · ${root.name}`,
        detail: root.namespace || undefined,
        phases: root.phases,
        statusError: root.statusError,
      },
    },
  ];
  const edges: WorkloadMapEdge[] = [];

  const link = (source: string, target: string) =>
    edges.push({ id: `${source}->${target}`, source, target });

  // The engine's nil slices arrive as null. The root component comes first in
  // the rollup and is not a node of the map, so lookups go by name.
  const rollups = new Map((attribution?.Components ?? []).map(entry => [entry.Name, entry]));
  // The root component owns pods when its definition holds the pod template, as
  // a Deployment's does. It is the first entry and is not a component of the
  // tree, so its count and its pods belong on the card of the workload.
  const rootComponent = attribution?.Components[0];

  // How often each component name occurs in the tree, and which names sit under
  // it. A name that occurs more than once has one rollup for all its places.
  const occurrences = new Map<string, number>();
  const namesUnder = new Map<string, string[]>();
  const survey = (components: ComponentNode[] | null): string[] =>
    (components ?? []).flatMap(component => {
      occurrences.set(component.Name, (occurrences.get(component.Name) ?? 0) + 1);
      const below = (component.Instances ?? []).flatMap(instance => survey(instance.Children));
      namesUnder.set(component.Name, [component.Name, ...below]);
      return [component.Name, ...below];
    });
  survey(tree.Children);
  const repeatedComponents = [...occurrences].filter(([, n]) => n > 1).map(([name]) => name);
  // Components whose instances cannot be told apart by their key: the rollup has
  // one entry per key, so those instances would all show the same pods.
  const sharedKeys = new Set<string>();
  const isRepeated = (name: string) => (occurrences.get(name) ?? 0) > 1;

  // The finished (Succeeded) and starting (Pending) pods, counted once by
  // component name and instance key. Finished pods are never ready and are no
  // fault, and a pod that is starting is not one either, so a card says how many
  // of its pods are each. The rollup lacks these numbers, the rest comes from it.
  type Tally = { finished: number; pending: number };
  const tally = new Map<string, Map<string | null, Tally>>();
  const rootTally: Tally = { finished: 0, pending: 0 };
  for (const pod of attribution?.Pods ?? []) {
    const field = pod.Phase === 'Succeeded' ? 'finished' : pod.Phase === 'Pending' ? 'pending' : '';
    if (field) {
      rootTally[field]++;
      const byKey = tally.get(pod.Component) ?? new Map<string | null, Tally>();
      const entry = byKey.get(pod.InstanceKey) ?? { finished: 0, pending: 0 };
      entry[field]++;
      byKey.set(pod.InstanceKey, entry);
      tally.set(pod.Component, byKey);
    }
  }
  const tallyUnder = (names: string[]): Tally => {
    const sum: Tally = { finished: 0, pending: 0 };
    for (const name of names) {
      for (const entry of tally.get(name)?.values() ?? []) {
        sum.finished += entry.finished;
        sum.pending += entry.pending;
      }
    }
    return sum;
  };

  const addPods = (parentId: string, name: string, key: string | null) => {
    if (!showPods || !attribution || isRepeated(name)) {
      return;
    }
    // The worst pods come first, so the ones that need a look are not the ones
    // folded away behind the cap.
    const pods = attribution.Pods.filter(
      (pod: AttributedPod) => pod.Component === name && pod.InstanceKey === key
    ).sort((a, b) => phaseRank(a.Phase) - phaseRank(b.Phase));
    // The workload's name opens every pod name, so it is dropped to keep the
    // part that tells the pods apart.
    const prefix = `${root.name}-`;
    pods.slice(0, MAX_PODS_PER_INSTANCE).forEach(pod => {
      const podId = `${parentId}/pod:${encodeURIComponent(`${pod.Namespace}/${pod.Name}`)}`;
      const label = pod.Name.startsWith(prefix)
        ? `\u2026-${pod.Name.slice(prefix.length)}`
        : pod.Name;
      nodes.push({
        id: podId,
        data: {
          kind: 'pod',
          label,
          fullName: pod.Name,
          detail: `${pod.Phase} \u00b7 ${
            nodeNames[`${pod.Namespace}/${pod.Name}`] ?? 'unscheduled'
          }`,
          podPhase: pod.Phase,
        },
      });
      link(parentId, podId);
    });
    if (pods.length > MAX_PODS_PER_INSTANCE) {
      const moreId = `${parentId}/more`;
      const hidden = pods.slice(MAX_PODS_PER_INSTANCE);
      const worst = hidden[0].Phase;
      const worstCount = hidden.filter(pod => pod.Phase === worst).length;
      nodes.push({
        id: moreId,
        data: {
          kind: 'more',
          label: `+${hidden.length} more pods${
            worst === 'Running' ? '' : `, ${worstCount} ${worst}`
          }`,
          podPhase: worst,
        },
      });
      link(parentId, moreId);
    }
  };

  const addComponents = (parentId: string, components: ComponentNode[] | null) => {
    (components ?? []).forEach((component, componentIndex) => {
      const componentId = `${parentId}/${componentIndex}:${encodeURIComponent(component.Name)}`;
      const instances = component.Instances ?? [];
      const [only] = instances;
      // An empty key is a key, as the engine reads it, so it is not folded away.
      const folded =
        instances.length === 1 && typeof only.InstanceKey !== 'string' && !only.ReplicaKey;

      nodes.push({
        id: componentId,
        data: {
          kind: 'component',
          label: component.Name || `component ${componentIndex + 1}`,
          detail: joinLines(
            kindLabel(component.Kind),
            folded ? scaleRangeLabel(only.Scale) : undefined
          ),
          count: folded ? only.Scale?.replicas : undefined,
          ...(isRepeated(component.Name)
            ? {}
            : {
                ready: rollups.get(component.Name)?.Ready,
                total: rollups.get(component.Name)?.Total,
                // The engine credits a pod to the parents of its component by the
                // first parent it saw, so under a repeated name the rollup and the
                // names below do not describe the same pods.
                ...(rollups.has(component.Name) &&
                !(namesUnder.get(component.Name) ?? []).some(isRepeated)
                  ? tallyUnder(namesUnder.get(component.Name) ?? [component.Name])
                  : {}),
              }),
        },
      });
      link(parentId, componentId);

      if (folded) {
        addPods(componentId, component.Name, null);
        addComponents(componentId, only.Children);
        return;
      }
      // Keyed by the instance and replica keys, so a card keeps its id (and the
      // focus on it) when another instance appears before it. The keys are
      // encoded: a raw one could hold the separators of an id.
      const taken = new Set<string>();
      instances.forEach((instance, instanceIndex) => {
        const key = [instance.InstanceKey, instance.ReplicaKey]
          .filter(Boolean)
          .map(part => encodeURIComponent(part as string))
          .join('/');
        let instanceId = `${componentId}#${key || instanceIndex}`;
        if (taken.has(instanceId)) {
          instanceId = `${instanceId}#${instanceIndex}`;
        }
        taken.add(instanceId);
        const shared =
          instances.filter(other => other.InstanceKey === instance.InstanceKey).length > 1;
        if (shared) {
          sharedKeys.add(component.Name);
        }
        const counts = shared
          ? undefined
          : rollups
              .get(component.Name)
              ?.Instances.find(entry => entry.InstanceKey === instance.InstanceKey);
        nodes.push({
          id: instanceId,
          data: {
            kind: 'instance',
            label:
              instanceLabel(instance.InstanceKey, instance.ReplicaKey) ||
              `instance ${instanceIndex + 1}`,
            detail: joinLines(
              'instance',
              kindLabel(component.Kind),
              scaleRangeLabel(instance.Scale)
            ),
            count: instance.Scale?.replicas,
            ...(counts && !isRepeated(component.Name)
              ? {
                  ready: counts.Ready,
                  total: counts.Total,
                  // An instance of a component with children may count the pods
                  // of those children too, which the tree cannot tell, so only a
                  // leaf instance says how many of its pods are finished or starting.
                  ...((instance.Children ?? []).length === 0
                    ? tally.get(component.Name)?.get(instance.InstanceKey) ?? {
                        finished: 0,
                        pending: 0,
                      }
                    : {}),
                }
              : {}),
          },
        });
        link(componentId, instanceId);
        if (!shared) {
          addPods(instanceId, component.Name, instance.InstanceKey);
        }
        addComponents(instanceId, instance.Children);
      });
    });
  };

  if (rootComponent) {
    nodes[0].data.ready = rootComponent.Ready;
    nodes[0].data.total = rootComponent.Total;
    Object.assign(nodes[0].data, rootTally);
    addPods(ROOT_NODE_ID, rootComponent.Name, null);
  }
  addComponents(ROOT_NODE_ID, tree.Children);
  return {
    nodes,
    edges,
    repeatedComponents: [...repeatedComponents, ...[...sharedKeys].filter(n => !isRepeated(n))],
  };
}
