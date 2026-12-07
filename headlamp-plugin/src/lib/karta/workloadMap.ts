// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import type { ComponentNode, GroupVersionKind, Scale, WorkloadTree } from './karta.types';
import { podResourcesLabel } from './podResources';

// Pods shown under one instance before the rest collapse into a "+N more pods" node.
export const MAX_PODS_PER_INSTANCE = 8;

export const ROOT_NODE_ID = 'root';

export type WorkloadMapNodeKind = 'root' | 'component' | 'instance' | 'pod' | 'morePods';

export interface WorkloadMapNodeData {
  kind: WorkloadMapNodeKind;
  label: string;
  // The second line: the namespace of the workload, what a component or an
  // instance is, or where a pod runs.
  detail?: string;
  // The replica count, shown as a badge next to the label.
  count?: number;
  // What one pod of the instance asks for.
  resources?: string;
  // Set on the root only: the phases of the whole workload.
  phases?: string[];
  statusError?: string;
  // Set on a pod only, and what colours it.
  podPhase?: string;
}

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
}

export interface WorkloadMapPod {
  name: string;
  phase: string;
  // Absent for a pod the scheduler has not placed.
  node?: string;
}

export interface WorkloadMapRoot {
  name: string;
  kind: string;
  // Absent for a workload that is not namespaced.
  namespace?: string;
  phases: string[];
  statusError?: string;
}

// Pods are keyed by the id of the node they sit under: an instance node, or
// the component node of a component with a single unkeyed instance. The ids
// come from this module, so a caller that attributes pods reads them off the
// nodes it was given.
export type WorkloadMapPods = ReadonlyMap<string, readonly WorkloadMapPod[]>;

// The bounds a workload can scale between, such as "scale 8..32". Absent when
// it declares none: a fixed replica count is the badge's to show.
export function scaleRangeLabel(scale: Scale | null | undefined): string | undefined {
  if (scale?.minReplicas === undefined && scale?.maxReplicas === undefined) {
    return undefined;
  }
  return `scale ${scale.minReplicas ?? 0}..${scale.maxReplicas ?? ''}`;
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

const joinLines = (...parts: (string | undefined)[]) =>
  parts.filter(Boolean).join(' · ') || undefined;

// The component, instance and pod structure of a workload as a graph, top
// down: the workload, its components, their instances, then the child
// components of each instance. A component with one instance and no key to tell
// it by has nothing to show on the instance level, so the instance is folded
// into the component and the component takes its scale and resources.
export function buildWorkloadMap(
  tree: WorkloadTree,
  root: WorkloadMapRoot,
  pods?: WorkloadMapPods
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

  const addPods = (parentId: string) => {
    const attributed = pods?.get(parentId) ?? [];
    attributed.slice(0, MAX_PODS_PER_INSTANCE).forEach((pod, index) => {
      const id = `${parentId}/pod:${index}`;
      nodes.push({
        id,
        data: {
          kind: 'pod',
          label: pod.name,
          detail: `${pod.phase} · ${pod.node ?? 'unscheduled'}`,
          podPhase: pod.phase,
        },
      });
      link(parentId, id);
    });
    const hidden = attributed.length - MAX_PODS_PER_INSTANCE;
    if (hidden > 0) {
      const id = `${parentId}/more`;
      nodes.push({ id, data: { kind: 'morePods', label: `+${hidden} more pods` } });
      link(parentId, id);
    }
  };

  const addComponents = (parentId: string, components: ComponentNode[]) => {
    components.forEach((component, componentIndex) => {
      const componentId = `${parentId}/${componentIndex}:${component.Name}`;
      const [only] = component.Instances;
      const folded = component.Instances.length === 1 && !only.InstanceKey && !only.ReplicaKey;

      nodes.push({
        id: componentId,
        data: {
          kind: 'component',
          label: component.Name,
          detail: joinLines(
            kindLabel(component.Kind),
            folded ? scaleRangeLabel(only.Scale) : undefined
          ),
          count: folded ? only.Scale?.replicas : undefined,
          resources: folded ? podResourcesLabel(only.ExtractedInstance) : undefined,
        },
      });
      link(parentId, componentId);

      if (folded) {
        addPods(componentId);
        addComponents(componentId, only.Children);
        return;
      }
      component.Instances.forEach((instance, instanceIndex) => {
        const instanceId = `${componentId}#${instanceIndex}`;
        nodes.push({
          id: instanceId,
          data: {
            kind: 'instance',
            label:
              instanceLabel(instance.InstanceKey, instance.ReplicaKey) ||
              `instance ${instanceIndex + 1}`,
            detail: joinLines('instance', scaleRangeLabel(instance.Scale)),
            count: instance.Scale?.replicas,
            resources: podResourcesLabel(instance.ExtractedInstance),
          },
        });
        link(componentId, instanceId);
        addPods(instanceId);
        addComponents(instanceId, instance.Children);
      });
    });
  };

  addComponents(ROOT_NODE_ID, tree.Children);
  return { nodes, edges };
}
