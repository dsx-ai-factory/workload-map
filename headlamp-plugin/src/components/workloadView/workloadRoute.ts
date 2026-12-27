// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

export const WORKLOAD_ROUTE_NAME = 'workload-map-workload';
export const WORKLOAD_ROUTE_PATH =
  '/workload-map/workloads/:clusterName/:group/:version/:kind/:namespace/:name';

// A path segment cannot be empty, and neither a core API group nor the
// namespace of a cluster-scoped workload has a value. Kubernetes names cannot
// contain an underscore, so it cannot collide with a real one.
const EMPTY = '_';

export interface WorkloadRef {
  cluster: string;
  group: string;
  version: string;
  kind: string;
  namespace: string;
  name: string;
}

// One string for one workload. A Kind and a name can repeat across clusters, API
// groups, versions and namespaces, so every field is part of it. Used where the
// identity must differ: the drawer's id and the view's component key.
export function workloadKey(ref: WorkloadRef): string {
  return [ref.cluster, ref.group, ref.version, ref.kind, ref.namespace, ref.name].join('/');
}

// The cluster is named clusterName: Headlamp reads a `cluster` route
// parameter as its own selected-clusters path segment.
export type WorkloadRouteParams = Record<
  'clusterName' | 'group' | 'version' | 'kind' | 'namespace' | 'name',
  string
>;

export function toWorkloadRouteParams(ref: WorkloadRef): WorkloadRouteParams {
  return {
    clusterName: ref.cluster,
    group: ref.group || EMPTY,
    version: ref.version,
    kind: ref.kind,
    namespace: ref.namespace || EMPTY,
    name: ref.name,
  };
}

export function fromWorkloadRouteParams(params: Partial<WorkloadRouteParams>): WorkloadRef {
  return {
    cluster: params.clusterName ?? '',
    group: params.group === EMPTY ? '' : params.group ?? '',
    version: params.version ?? '',
    kind: params.kind ?? '',
    namespace: params.namespace === EMPTY ? '' : params.namespace ?? '',
    name: params.name ?? '',
  };
}
