<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# TrainJob controller behavior

Summarized by the team that owns the operator, from its reconcile loop.

- The controller creates `spec.replicas` pods from `spec.template`. Each pod
  carries the labels `training.example.com/job-name: <name>` and
  `training.example.com/replica-index: "<i>"`, and an owner reference to the
  TrainJob with `controller: true`.
- It writes `status.observedGeneration` on every reconcile.
- `status.phase` is `Pending` until every pod is scheduled, `Running` once
  they are, `Succeeded` when every pod exits 0, and `Failed` after
  `spec.backoffLimit` pod failures. It never writes another phase.
- `status.readyReplicas` counts ready pods. It is `omitempty`: absent when no
  pod is ready.
- Setting `spec.suspend: true` makes the controller delete the pods and set the
  condition `Suspended` to `True` with reason `SuspendedByUser`. It does not
  change `status.phase`, which stays `Running`. Clearing `spec.suspend` sets the
  condition to `False` with reason `Resumed` and recreates the pods.
- When a pod crashes and is restarted, the controller sets the condition
  `PodRestarting` to `True`, and back to `False` once every pod is ready again.
- The controller writes no other condition types.
