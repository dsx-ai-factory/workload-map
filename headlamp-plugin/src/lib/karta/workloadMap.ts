// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import type { ComponentNode, GroupVersionKind, Scale, WorkloadTree } from './karta.types';
import { podResourcesLabel } from './podResources';

export const ROOT_NODE_ID = 'root';

export type WorkloadMapNodeKind = 'root' | 'component' | 'instance';

// A type alias and not an interface: the renderer asks node data for an index signature.
export type WorkloadMapNodeData = {
  kind: WorkloadMapNodeKind;
  label: string;
  // The second line: the namespace of the workload, or what a component or an
  // instance is.
  detail?: string;
  // The replica count, shown as a badge next to the label.
  count?: number;
  // What one pod of the instance asks for.
  resources?: string;
  // Set on the root only: the phases of the whole workload.
  phases?: string[];
  statusError?: string;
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

const joinLines = (...parts: (string | undefined)[]) =>
  parts.filter(Boolean).join(' · ') || undefined;

// The component and instance structure of a workload as a graph, top
// down: the workload, its components, their instances, then the child
// components of each instance. A component with one instance and no key to tell
// it by has nothing to show on the instance level, so the instance is folded
// into the component and the component takes its scale and resources.
export function buildWorkloadMap(tree: WorkloadTree, root: WorkloadMapRoot): WorkloadMap {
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

  // The engine's nil slices arrive as null.
  const addComponents = (parentId: string, components: ComponentNode[] | null) => {
    (components ?? []).forEach((component, componentIndex) => {
      const componentId = `${parentId}/${componentIndex}:${component.Name}`;
      const instances = component.Instances ?? [];
      const [only] = instances;
      const folded = instances.length === 1 && !only.InstanceKey && !only.ReplicaKey;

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
          resources: folded ? podResourcesLabel(only.ExtractedInstance) : undefined,
        },
      });
      link(parentId, componentId);

      if (folded) {
        addComponents(componentId, only.Children);
        return;
      }
      // Keyed by the instance and replica keys, so a card keeps its id (and the
      // focus on it) when another instance appears before it.
      const taken = new Set<string>();
      instances.forEach((instance, instanceIndex) => {
        const key = instanceLabel(instance.InstanceKey, instance.ReplicaKey);
        let instanceId = `${componentId}#${key || instanceIndex}`;
        if (taken.has(instanceId)) {
          instanceId = `${instanceId}~${instanceIndex}`;
        }
        taken.add(instanceId);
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
            resources: podResourcesLabel(instance.ExtractedInstance),
          },
        });
        link(componentId, instanceId);
        addComponents(instanceId, instance.Children);
      });
    });
  };

  addComponents(ROOT_NODE_ID, tree.Children);
  return { nodes, edges };
}
