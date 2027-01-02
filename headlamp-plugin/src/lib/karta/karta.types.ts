// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

export interface Karta {
  apiVersion: string;
  kind: string;
  // resourceVersion is absent on catalog definitions, which never change.
  metadata: {
    name: string;
    resourceVersion?: string;
    creationTimestamp?: string;
    generation?: number;
  };
  // Optional at every level because the CRD requires none of it: a Karta
  // applied while the validating webhook is down can be missing spec
  // entirely. Readers must use optional chaining.
  spec?: {
    experimental?: boolean;
    structureDefinition?: {
      rootComponent?: {
        name?: string;
        kind?: GroupVersionKind;
      };
      // Not a full mirror of ComponentDefinition.
      childComponents?: { name: string }[];
    };
  };
  // Written by the operator, so absent on catalog definitions and on a CR the
  // operator has not reconciled.
  status?: {
    conditions?: {
      type: string;
      status: string;
      reason?: string;
      message?: string;
      observedGeneration?: number;
    }[];
  };
}

export interface Workload {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    namespace?: string;
    creationTimestamp?: string;
    uid?: string;
    resourceVersion?: string;
    ownerReferences?: { controller?: boolean }[];
  };
  [field: string]: unknown;
}

export interface GroupVersionKind {
  group: string;
  version: string;
  kind: string;
}

export interface Scale {
  replicas?: number;
  minReplicas?: number;
  maxReplicas?: number;
}

export interface WorkloadStatus {
  Phases: string[];
}

export interface ComponentNode {
  Name: string;
  Kind: GroupVersionKind | null;
  HasPodDefinition: boolean;
  Instances: InstanceNode[];
}

// What the engine reads off the workload for one instance. Nothing in it is
// read here yet.
export type ExtractedInstance = Record<string, unknown>;

export interface InstanceNode {
  InstanceKey: string | null;
  ReplicaKey: string | null;
  Scale: Scale | null;
  ExtractedInstance: ExtractedInstance | null;
  Children: ComponentNode[];
}

export interface WorkloadTree {
  Status: WorkloadStatus | null;
  Children: ComponentNode[];
}

// The part of a pod the engine reads. Selectors are jq paths evaluated against
// the whole object, so any other field may matter and is kept. This is the plain
// Kubernetes JSON. A Headlamp KubeObject is not: pass its jsonData.
export interface OwnerReference {
  apiVersion?: string;
  kind?: string;
  name?: string;
  uid?: string;
  controller?: boolean;
  [field: string]: unknown;
}

export interface Pod {
  apiVersion?: string;
  kind?: string;
  metadata: {
    name: string;
    namespace?: string;
    uid?: string;
    resourceVersion?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    ownerReferences?: OwnerReference[];
    [field: string]: unknown;
  };
  status?: {
    phase?: string;
    conditions?: { type: string; status: string; [field: string]: unknown }[];
    [field: string]: unknown;
  };
  [field: string]: unknown;
}

// An object above the pods, such as a ReplicaSet, a Job or a StatefulSet. Only
// its uid and its owner references are read.
export interface Owner {
  metadata: {
    uid?: string;
    resourceVersion?: string;
    ownerReferences?: OwnerReference[];
    [field: string]: unknown;
  };
  [field: string]: unknown;
}

export interface AttributedPod {
  Name: string;
  Namespace: string;
  Component: string;
  // Null for a component with a single instance.
  InstanceKey: string | null;
  Phase: string;
  // False for a Succeeded or Failed pod, whose Ready condition can be stale.
  Ready: boolean;
}

export interface UnattributedPod {
  Name: string;
  Namespace: string;
  Reason: string;
}

// Pods attributed directly to one instance of a component.
export interface InstanceRollup {
  InstanceKey: string | null;
  Ready: number;
  Total: number;
}

export interface ComponentRollup {
  Name: string;
  // Cover the component and all of its descendants.
  Ready: number;
  Total: number;
  // One entry per instance key, summed across the parent instances: a component
  // under several parent instances has no separate counts per tree node. A pod
  // names the instance of its own component. It counts toward an instance of a
  // component above it only when that component has an instance selector that
  // matches the pod.
  Instances: InstanceRollup[];
}

export interface PodAttribution {
  Pods: AttributedPod[];
  Unattributed: UnattributedPod[];
  // The root component first, then one entry per tree component in tree order,
  // including components with no pods. The root counts every pod.
  Components: ComponentRollup[];
  // What could not be resolved without failing the call. An ancestor instance
  // whose selector could not be evaluated for a pod: that pod still counts toward
  // the ancestor total, but toward none of its instances. Pods left out because
  // their owner chain ran past the depth limit.
  Warnings: string[];
}
