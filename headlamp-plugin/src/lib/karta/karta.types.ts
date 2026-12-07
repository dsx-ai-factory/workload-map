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

// Quantities as the cluster writes them, such as "500m" or "64Gi".
export type ResourceList = Record<string, string>;

export interface PodSpecResources {
  containers?: { name?: string; resources?: { requests?: ResourceList; limits?: ResourceList } }[];
}

// What the engine reads off the workload for one instance. Only the pod
// resources are typed: the rest is not read here.
export interface ExtractedInstance {
  podTemplateSpec?: { spec?: PodSpecResources };
  podSpec?: PodSpecResources;
  // The pod spec of a definition that extracts it in parts: its containers, or a single one.
  fragmentedPodSpec?: PodSpecResources & {
    container?: NonNullable<PodSpecResources['containers']>[number];
    // The resources of the pod as a whole, when no container carries them.
    resources?: { requests?: ResourceList; limits?: ResourceList };
  };
  scale?: Scale;
}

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
