// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// One row of the workloads table: a live workload projected through its Karta
// definition. Not a KubeObject, so ResourceTable cannot render it.
export interface WorkloadRow {
  id: string;
  name: string;
  namespace: string;
  cluster: string;
  kind: string;
  apiGroup: string;
  version: string;
  creationTimestamp: string;

  // Karta-normalized phases, in no guaranteed order.
  phases: string[];
  // Set when the status could not be evaluated, in which case phases is empty
  // rather than holding the last known result.
  statusError?: string;

  componentsCount: number;

  // The Karta resource the row was read through. Absent for a built-in catalog
  // definition, which has no resource in the cluster to open.
  definitionName?: string;
}
