// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// The kinds Headlamp's map loads without the user switching a source on: its
// Workloads group. Every other custom resource sits in a group that starts off,
// and nothing outside the map can turn a source on, so a link to one of those
// opens a map that does not show the workload. Keep this in step with the
// Workloads group of the Headlamp version the plugin targets.
const SHOWN_BY_DEFAULT = new Set([
  '/Pod',
  'apps/Deployment',
  'apps/StatefulSet',
  'apps/DaemonSet',
  'apps/ReplicaSet',
  'batch/Job',
  'batch/CronJob',
  'jobset.x-k8s.io/JobSet',
]);

export function isShownOnMapByDefault(group: string, kind: string): boolean {
  return SHOWN_BY_DEFAULT.has(`${group}/${kind}`);
}
