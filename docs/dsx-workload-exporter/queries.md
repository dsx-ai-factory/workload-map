---
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation
title: DSX Workload Exporter Query Examples
sidebar-title: Query Examples
description: Look up PromQL queries for workload status, workload age, and CPU, memory, and GPU use by workload.
---

The DSX workload exporter identifies the workload that owns each Pod. These Prometheus Query Language (PromQL) examples join that identity with CPU, memory, and GPU measurements. Use them to compare resource use across workload components or investigate a workload that appears idle.

To collect the inputs, refer to [Installation](installation.md) and [Configuration](configuration.md). For metric names and labels, refer to the [metric reference](https://github.com/dsx-ai-factory/workload-map/blob/main/docs/keps/0001-metrics-exporter/README.md#metrics).

## Current Observations and Workload Age

Filter Pod attribution and status by `observation_valid="true"` for verified
observations. A workload can have verified status even when its phase is `Failed`.
The following query selects workloads with verified `Running` status.

```promql
dsx_workload_status{phase="Running",observation_valid="true"} == 1
```

To list verified Pod-to-workload mappings, use the following query.

```promql
dsx_workload_pod_info{observation_valid="true"}
```

No health join is needed for these queries. Use
`dsx_exporter_observation_valid` for collection health and workload failure
reasons. Scrape freshness remains a separate requirement.

Workload age in seconds comes from the root's creation timestamp.

```promql
time() - max by (namespace, workload_name, workload_uid) (
  dsx_workload_created_timestamp_seconds
)
```

This metric has only `namespace`, `workload_name`, and `workload_uid` as exporter-defined labels. It has no `observation_valid` label. Missing timestamps or failed
root verification omit the sample. Status evaluation failure alone does
not invalidate verified creation metadata. The aggregation merges replicas that
report the same creation time. It cannot detect disagreement between replicas.

## Inputs and Identity

NVIDIA Data Center GPU Manager (DCGM) Exporter reports GPU measurements. cAdvisor
reports container CPU and memory measurements. Both use `pod` for the Pod name.
The DSX workload exporter uses `pod_name`. The following samples show the external labels.

```prometheus
DCGM_FI_DEV_GPU_UTIL{namespace="team-a",pod="prefill-0",UUID="GPU-a",gpu="0"} 90
DCGM_FI_DEV_GPU_UTIL{namespace="team-a",pod="decode-0",UUID="GPU-b",gpu="0"} 1
DCGM_FI_DEV_FB_USED{namespace="team-a",pod="decode-0",UUID="GPU-b",gpu="0"} 4096
container_cpu_usage_seconds_total{namespace="team-a",pod="decode-0",container="worker"} 1234
container_memory_working_set_bytes{namespace="team-a",pod="decode-0",container="worker"} 536870912
```

DCGM reports GPU utilization as a percentage and framebuffer usage in MiB. Multiply MiB by `1048576` to get bytes. cAdvisor reports cumulative CPU time in seconds. Applying `rate()` gives average cores. The cAdvisor working set is in bytes. A workload can occupy memory while it is idle. A CPU-only frontend can have no GPU series.

On Pod attribution, DCGM, and cAdvisor inputs, `namespace` identifies the measured
Pod's namespace. Status and creation metrics use the root workload's namespace,
which is empty for cluster-scoped roots. A root can own Pods in several namespaces.
Join root evidence to Pod-derived measurements by `workload_uid`, not namespace.
The resource examples below keep Pod namespaces as separate groups. Omit `namespace`
from the final aggregation to combine them for a workload.

External `pod` and DSX `pod_name` must identify the measured Pod. Check that the scrape configuration preserves that Pod
identity when it adds labels for the exporter Pod. If scrape label collisions produce `exported_namespace` or `exported_pod`,
normalize them before using these examples. Keep exporter target labels until
deduplication.

The CPU query copies the external `pod` value into `pod_name` with
[`label_replace`](https://prometheus.io/docs/prometheus/latest/querying/functions/#label_replace).
The original `pod` label stays intact. GPU examples use `pod_uid` on both sides
for the join. A name-only join can match a replacement Pod to its predecessor.

The examples assume one cluster and one measurement series per container or GPU
entity after external-source deduplication. The DSX rule below only deduplicates
attribution. Duplicate cAdvisor scrapes would still inflate a CPU sum. Preserve
container and device identity when deduplicating those sources.

For extra metadata, join labels or annotations exposed by
[kube-state-metrics](https://github.com/kubernetes/kube-state-metrics/blob/main/docs/developer/cli-arguments.md)
with the relevant allowlists enabled. Relabeling can copy existing sample labels
or add static labels. Additional workload metadata must come from a source such as kube-state-metrics.

### Several Clusters in One Backend

Add a `cluster` label to DSX, DCGM, and cAdvisor metrics through the monitoring
configuration. With Prometheus Operator, configure each source's ServiceMonitor
endpoint as follows.

```yaml
relabelings:
  - action: replace
    targetLabel: cluster
    replacement: cluster-a
```

Use the same value for all sources in one cluster and a different value for each
other cluster. Preserve `cluster` in every deduplication, join, and aggregation key
below, including workload age. An OpenTelemetry Collector can supply the same label.

### Several Exporter Replicas

With [leader election](configuration.md#high-availability), only the exporter Pod
that holds the Lease serves Pod attribution, status, and creation time. After a
handover, another exporter Pod serves these series, with different `pod` and
`instance` target labels. The aggregations on this page drop those labels, and a
handover usually shows as a short gap. Queries can also return both Pods' rows for
a short time: until Prometheus next scrapes the previous holder and marks its
series stale, or during an overlap. Each exporter Pod reads its own cache, so
these rows can differ. For example, after a configured label changes, one Pod can
report `team="research"` while the other still reports `team="production"`. The
deduplication rule below merges identical rows. It rejects rows that differ, so
the Pod has no attribution until the older rows go stale.

## 1. Deduplicate Pod Attribution

Merge identical mappings and reject differences in identity, configured labels, or
observation validity. Check conflicts before filtering for valid mappings so that
one valid replica cannot hide a failing replica.

Here, `team` is the custom label from the
[label rule example](configuration.md#configured-labels).
That rule reads the workload root's `metadata.labels["example.com/team"]`.
For `example.com/team: research`, the expected metric label is `team="research"`.

```yaml
groups:
  - name: dsx-attribution
    interval: 30s
    rules:
      - record: dsx:pod_attribution:unique
        expr: |
          max by (namespace, pod_name, pod_uid, workload_name, workload_group, workload_version,
                  workload_kind, workload_uid, owner_resolution, component, component_instance,
                  replica_group_id, observation_valid, team) (
            dsx_workload_pod_info
          )
          and on (namespace, pod_name)
          (count by (namespace, pod_name) (
            group by (namespace, pod_name, pod_uid, workload_name, workload_group, workload_version,
                      workload_kind, workload_uid, owner_resolution, component, component_instance,
                      replica_group_id, observation_valid, team) (
              dsx_workload_pod_info
            )
          ) == 1)
```

For other `labelRules`, add those label names to both lists above and to the
`group_left` and `sum by` lists in the following queries. Otherwise aggregation
drops them and the conflict check cannot detect disagreements in those values.

An absent `team` label also works. The rule rejects conflicting Pod UIDs for the
same name while both are visible. The following queries use this recording rule. You can also inline its expression.

## 2. CPU and Memory by Component Instance and Group

Convert CPU seconds into average cores over five minutes, exclude sandbox rows,
attach verified DSX mappings, then sum by workload and component identity.
Multiplying by an attribution value of `1` preserves the measurement.

```promql
sum by (namespace, workload_group, workload_version, workload_kind, workload_name, workload_uid,
        owner_resolution, component, component_instance, replica_group_id, team) (
  label_replace(
    rate(container_cpu_usage_seconds_total{
      namespace!="", pod!="", container!="", container!="POD"
    }[5m]),
    "pod_name", "$1", "pod", "(.+)"
  )
  * on (namespace, pod_name)
    group_left (workload_group, workload_version, workload_kind, workload_name, workload_uid,
                owner_resolution, component, component_instance, replica_group_id, team)
    dsx:pod_attribution:unique{observation_valid="true",component!="<unknown>",component_instance!="<unknown>"}
)
```

For memory, replace the `rate(...)` argument inside `label_replace` with
`container_memory_working_set_bytes{namespace!="",pod!="",container!="",container!="POD"}`.
Keep the label copy, join and sum. The result is bytes.

These name-based cAdvisor joins retain their Pod-name reuse limitation. They also
attach the current mapping to a five-minute CPU rate. They cannot establish that
component attribution stayed unchanged throughout that window.

## 3. GPU Measurements by Pod UID

Enable DCGM's `DCGM_EXPORTER_KUBERNETES_ENABLE_POD_UID=true` (default false), enable
Kubernetes mapping and required Pod-read access, and verify `pod_uid` in the output.
For details, refer to [DCGM Exporter configuration](https://docs.nvidia.com/datacenter/dcgm/latest/reference/command-line-reference/dcgm-exporter.html).
The sample measurements above omit this optional label. The GPU queries require it and exclude measurements without a UID. The following query joins GPU utilization with the verified mapping for each Pod UID.

```promql
DCGM_FI_DEV_GPU_UTIL{namespace!="",pod_uid!=""}
* on (namespace, pod_uid)
  group_left (workload_group, workload_version, workload_kind, workload_name, workload_uid,
              owner_resolution, component, component_instance, replica_group_id, team)
  dsx:pod_attribution:unique{observation_valid="true",component!="<unknown>",component_instance!="<unknown>"}
```

The join retains external Pod and device labels. For average GPU utilization,
aggregate the joined result with `avg by` using the workload and component keys
from the CPU query. Deduplicate physical measurements first. Averages can hide a
busy device. Use valid utilization samples in the range 0 to 100 and treat missing
or invalid values as missing telemetry, not zero activity.

## 3a. GPUs Shared Through a Scheduler Reservation Pod

Some GPU-sharing schedulers give a Pod part of a GPU without an `nvidia.com/gpu`
request. The scheduler creates a reservation Pod that requests `nvidia.com/gpu`,
while the consumer Pods carry no device request. The kubelet records the
allocation on the reservation Pod, so DCGM's `pod`, `namespace` and `pod_uid`
labels name the reservation Pod. The query in section 3 then attributes the
device to the reservation Pod or drops it, and the consumer Pods show no GPU
measurements. Excluding reservation Pods from observation, as section 4 suggests
for idleness decisions, hides that GPU time instead of attributing it.

KAI Scheduler's binder links the Pods of one sharing group and the reservation
Pod records the device. The binder and reservation Pod use the following metadata.

- Every consumer Pod and the reservation Pod carry the label `runai-gpu-group`
  with the same value. The binder keeps one reservation Pod per node and group,
  and a group value can appear on more than one node.
- The reservation Pod carries the annotation `run.ai/reserve_for_gpu_index`,
  written by its container shortly after start, whose value is the GPU UUID that
  DCGM reports in `UUID`.
- Reservation Pods live in one namespace, `kai-resource-reservation` by default.

Expose the group, the device and the node as configured labels under
`exporter.metrics.labelRules` so the exporter emits them on
`dsx_workload_pod_info`. Keep the reservation namespace inside
`exporter.selection.namespaceSelector` and keep the bundled `core-pod-v1`
definition enabled under `exporter.kartaDefinitionSource.catalog` (both are on
by default), so each reservation Pod gets its own row.

```yaml
exporter:
  metrics:
    labelRules:
      - name: gpu_group
        metrics: [dsx_workload_pod_info]
        sources: [pod]
        expression: |
          has(object.metadata.labels) && "runai-gpu-group" in object.metadata.labels
            ? object.metadata.labels["runai-gpu-group"] : ""
      - name: gpu_uuid
        metrics: [dsx_workload_pod_info]
        sources: [pod]
        expression: |
          has(object.metadata.annotations) && "run.ai/reserve_for_gpu_index" in object.metadata.annotations
            ? object.metadata.annotations["run.ai/reserve_for_gpu_index"] : ""
      - name: node
        metrics: [dsx_workload_pod_info]
        sources: [pod]
        expression: |
          has(object.spec.nodeName) ? object.spec.nodeName : ""
```

These examples expect `DCGM_FI_DEV_GPU_UTIL` in percent, from 0 to 100.
[DCGM Exporter 4.9.0](https://github.com/NVIDIA/dcgm-exporter/releases/tag/4.9.0)
changes its default to `DCGM_FI_DEV_GPU_UTIL_RATIO`, from 0 to 1. To use that
default, replace the device input with `100 * DCGM_FI_DEV_GPU_UTIL_RATIO` before
applying the joins. The remaining percentage thresholds and GPU-hour conversion
then keep the same units.

Extend the `dsx:pod_attribution:unique` rule in section 1 with `gpu_group`,
`gpu_uuid`, and `node` in both label lists. Reservation rows then carry all three
and consumer rows carry `gpu_group` and `node`. The complete rule set, setup
walkthrough and `promtool` unit tests live in
[`examples/grafana/kai`](https://github.com/dsx-ai-factory/workload-map/blob/main/dsx-workload-exporter/examples/grafana/kai/README.md).
Its `dsx:pod_attribution:unique` rule also preserves `job` and `team` and keys
the conflict check on `(job, namespace, pod_name)` to match
[`examples/grafana/recording-rules.yaml`](https://github.com/dsx-ai-factory/workload-map/blob/main/dsx-workload-exporter/examples/grafana/recording-rules.yaml).
A sharing group is keyed by `(gpu_group, node)`. The core is one join on `UUID`
followed by a join that matches each consumer in the group.

```promql
# dsx:shared_gpu_util:device_by_job
max by (job, UUID) (DCGM_FI_DEV_GPU_UTIL)
* on (UUID) group_left (gpu_group, node)
  dsx:shared_gpu_device:group

# dsx:shared_gpu_util:device
max without (job) (dsx:shared_gpu_util:device_by_job)

# dsx:shared_gpu_util:by_consumer
dsx:shared_gpu_util:device
* on (gpu_group, node) group_right (UUID)
  dsx:shared_gpu_consumer:info

# dsx:shared_gpu_util:equal_share
dsx:shared_gpu_util:by_consumer
/ on (gpu_group, node) group_left
  dsx:shared_gpu_group:consumers
```

`dsx:shared_gpu_util:device_by_job` preserves the DCGM scrape job so the
dashboards can select its utilization and telemetry status. The other
utilization series aggregate across DCGM jobs. Their consumer `job` label
identifies the workload exporter, not the DCGM scrape.

`dsx:shared_gpu_consumer:info` records each active consumer Pod even when its
GPU mapping or utilization reading is missing. Its
`namespace!="kai-resource-reservation"` matcher excludes reservation Pods
before they receive a GPU UUID. If KAI uses a different reservation namespace,
change that matcher in this rule. When the exporter supplies `pod_phase`,
the rule also excludes `Succeeded` and `Failed` Pods.

`dsx:shared_gpu_device:group` holds one row per shared device, taken from
reservation rows whose annotation has the `GPU-` UUID form and kept only while
device and group map one to one. Pairs that do not map one to one are reported
in `dsx:shared_gpu_device:ambiguous` instead of failing the join for every
group. `dsx:shared_gpu_util:by_consumer` repeats the whole-device value on every
consumer to show shared-device activity alongside each consumer's workload
identity. Summing these values across consumers counts the same device more than once. `dsx:shared_gpu_util:equal_share`
splits the device value evenly because `dsx:shared_gpu_group:consumers`
counts the same Pods from `dsx:shared_gpu_consumer:info`.
Neither series measures the compute each consumer actually used, and a requested
GPU fraction is a scheduler grant rather than a measured share, so prefer
per-process measurements as weights when the sharing stack provides them.

Three series report overall mapping and telemetry coverage:
`dsx:shared_gpu_device:unattributed` (a mapped device whose group has no
consumer), `dsx:shared_gpu_group:unmapped_consumers` (consumers whose
reservation row is missing, not yet annotated, invalid or ambiguous, usually a
selection or definition problem) and `dsx:shared_gpu_device:unmeasured` (a
mapped device with no DCGM series from any job). The Grafana shared-GPU panels
derive missing telemetry for the selected job from
`dsx:shared_gpu_util:device_by_job`.

The following query uses the equal share to calculate utilized GPU-hours per workload over one hour.

```promql
sum by (namespace, workload_name, workload_uid) (
  sum_over_time(dsx:shared_gpu_util:equal_share[1h])
) / 12000
```

The divisor is 100 (percent) times 120 (30-second evaluations per hour). Adjust
it when changing the group interval. This is device busy time apportioned
equally, not allocated time or measured per-consumer compute.

While these rules are in use, add `gpu_uuid=""` to the selectors in sections 3
and 4, and exclude the reservation namespace by name as well. A reservation Pod
carries no UUID until its annotation appears, so the namespace term keeps it
from being attributed as a tenant workload in the meantime.

A consumer Pod that has terminated but still exists keeps its group label and
would otherwise receive a share. An optional fourth label rule excludes
`Succeeded` and `Failed` Pods: `name: pod_phase`,
`metrics: [dsx_workload_pod_info]`, `sources: [pod]` and the expression
`has(object.status) && has(object.status.phase) ? object.status.phase : ""`.

For several clusters in one backend, use the cluster-aware variant in
[`examples/grafana/kai`](https://github.com/dsx-ai-factory/workload-map/blob/main/dsx-workload-exporter/examples/grafana/kai/shared-gpu-rules.cluster.yaml).
It carries `cluster` in every matching key.

Two shapes are out of scope here. Multi-device fractional Pods carry one
`runai-gpu-group/<id>` label per device, and Multi-Instance GPU (MIG) devices have their own
identity.

A sharing stack that exposes its own Pod-to-device series, keyed by Pod UID and
GPU UUID, can replace the reservation Pod step by joining on `UUID` and then on
`pod_uid`.

## 4. Low Observed GPU Activity over Five Minutes

Find each observed device's maximum utilization, attach its current verified
mapping and retain the highest device value per group. Keep groups below `5%`
whose workload has verified Running status now. Reject current invalid status
replicas and workload failures observed in the window.

Reservation Pods may hold GPUs at low activity by design. Exclude them from tenant
idleness decisions through the [selection settings](configuration.md#selection),
or, after you enable the section 3a rules, add `gpu_uuid=""` to the selector
below together with a namespace exclusion for the reservation namespace
(`kai-resource-reservation` by default). The namespace term matters because a
reservation Pod carries no UUID until its annotation appears.

Either way, the Pod UID query below does not see the consumers of a shared
device, because their DCGM series carry the reservation Pod's identity. To test
shared consumers, replace the `DCGM_FI_DEV_GPU_UTIL` join inside the first
`max by` with
`max_over_time(dsx:shared_gpu_util:by_consumer[5m]) and dsx:shared_gpu_util:by_consumer`,
and keep the status guards. Intersecting with the current `by_consumer` series
keeps only consumers whose mapping is current, so a stale sample cannot outlive
its mapping. That series repeats the physical device value on every consumer and
carries the consumer's attribution labels, so a low value means the whole shared
device was quiet. This result covers shared Pods only. For a mixed workload,
check dedicated GPU activity separately before making a workload-level idleness
decision. Do not use `dsx:shared_gpu_util:equal_share` for idleness, because the
split understates activity. Filtering Pods also limits how much of the workload
the query observes.

```promql
(
  max by (namespace, workload_group, workload_version, workload_kind, workload_name, workload_uid,
          owner_resolution, component, component_instance, replica_group_id, team) (
    max_over_time(DCGM_FI_DEV_GPU_UTIL{namespace!="",pod_uid!=""}[5m])
    * on (namespace, pod_uid)
      group_left (workload_group, workload_version, workload_kind, workload_name, workload_uid,
                  owner_resolution, component, component_instance, replica_group_id, team)
      dsx:pod_attribution:unique{observation_valid="true",component!="<unknown>",component_instance!="<unknown>"}
  ) < 5
)
and on (workload_uid)
  (min by (workload_uid) (
    dsx_workload_status{phase="Running",observation_valid="true"}
  ) == 1)
unless on (workload_uid)
  dsx_workload_status{observation_valid="false"}
unless on (workload_uid)
  (min_over_time(dsx_exporter_observation_valid{scope="workload"}[5m]) == 0)
```

Results keep the observed maximum. `5%` and `5m` are examples. The UID join prevents
crossing Pod lifetimes, but does not establish continuous attribution, unchanged
groups or telemetry coverage. Failure diagnostics are sparse. Their absence does
not prove complete health history. Missing devices or rejected mappings can still
make a partially observed group appear quiet.

## Before Stopping or Scaling Down a Workload

If a workload has a busy GPU and a quiet GPU, losing the busy GPU's measurements
can make the whole workload appear idle. Before you act, check the following conditions.

1. Every expected Pod and GPU is reporting. Missing measurements do not mean zero usage.
2. Measurements and DSX samples are recent and cover the full window. Require verified mappings and status throughout the window. The absence of workload failure rows alone cannot establish coverage.
3. The same Pods and groups were present for the full window. After a Pod replacement, attribution change or verification recovery, start a new window.
4. Each device is counted once. For shared or partitioned GPUs, confirm whose usage each measurement represents.
5. The application has no queued requests or jobs waiting to run. GPU metrics alone cannot tell you that.

MIG may require a supported profiling metric such as
`DCGM_FI_PROF_GR_ENGINE_ACTIVE` (0 to 1), with a correspondingly adjusted threshold.
For native Kubernetes Dynamic Resource Allocation (DRA), use DCGM Exporter 4.8.4 or later with DRA and Pod UID mapping
enabled. Follow the [DRA setup](https://github.com/dsx-ai-factory/workload-map/blob/main/dsx-workload-exporter/examples/grafana/setup.md#gpu-measurements-from-dcgm)
for the required socket and ResourceSlice permissions. The query above does not
establish idleness for every GPU-sharing mode.
