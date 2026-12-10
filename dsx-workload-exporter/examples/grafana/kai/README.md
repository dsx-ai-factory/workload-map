<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# KAI Scheduler shared GPU attribution

When KAI Scheduler shares a single GPU across fractional Pods, consumer Pods
request no `nvidia.com/gpu` from Kubernetes. KAI allocates the physical GPU
through a reservation Pod instead. These Prometheus recording rules connect DCGM
device utilization on the reservation Pod back to the consumer Pods and their
Karta workloads without changing exporter code.

## Example: why the Pod UID join misses shared consumers

Suppose two fractional Pods (`runner-0` and `runner-1`, owned by Deployment
`runner-pool` in namespace `team-b`) share GPU `GPU-aaaa` on `node-1`, and the
device is `40%` busy.

KAI creates one reservation Pod (`gpu-reservation-1a2b3c4d` in
`kai-resource-reservation`) on `node-1` with `nvidia.com/gpu: 1`. The consumer
Pods carry no `nvidia.com/gpu` request. Because kubelet `pod-resources` only
records the device-plugin allocation on the reservation Pod, DCGM emits the
device reading under the reservation Pod's identity:

```prometheus
DCGM_FI_DEV_GPU_UTIL{UUID="GPU-aaaa",namespace="kai-resource-reservation",pod="gpu-reservation-1a2b3c4d",pod_uid="res-1"} 40
```

The standard GPU query in
[queries.md](../../../../docs/dsx-workload-exporter/queries.md#3-gpu-measurements-by-pod-uid)
and the default direct-query panels in [`../workload-overview.json`](../workload-overview.json)
and [`../workload-structure.json`](../workload-structure.json) join
`DCGM_FI_DEV_GPU_UTIL` to `dsx_workload_pod_info` on `pod_uid`. On a shared KAI
device, that join matches `pod_uid="res-1"` (the bare reservation Pod), never
`runner-0` or `runner-1`. Excluding `kai-resource-reservation` hides that `40%`
activity instead of attributing it to `runner-pool`. Workload inventory,
structure, CPU and RAM panels remain unaffected, and both dashboards include a
collapsed `KAI SHARED GPUS` section that uses the rules below when expanded.

KAI stamps the metadata needed to bridge the reservation Pod to its consumers:

- The binder writes the same `runai-gpu-group` label (`g-1`) onto the
  reservation Pod and onto every consumer Pod in that sharing group on `node-1`.
  One reservation Pod exists per `(gpu_group, node)` pair, and a group value can
  be reused on another node.
- Shortly after start, the reservation Pod writes the physical GPU UUID
  (`GPU-aaaa`) into its `run.ai/reserve_for_gpu_index` annotation.

Exporting `gpu_group`, `gpu_uuid` and `node` on `dsx_workload_pod_info` produces:

```prometheus
dsx_workload_pod_info{namespace="kai-resource-reservation",pod_name="gpu-reservation-1a2b3c4d",pod_uid="res-1",workload_kind="Pod",observation_valid="true",gpu_group="g-1",node="node-1",gpu_uuid="GPU-aaaa"} 1
dsx_workload_pod_info{namespace="team-b",pod_name="runner-0",pod_uid="r-0",workload_name="runner-pool",workload_kind="Deployment",observation_valid="true",gpu_group="g-1",node="node-1"} 1
dsx_workload_pod_info{namespace="team-b",pod_name="runner-1",pod_uid="r-1",workload_name="runner-pool",workload_kind="Deployment",observation_valid="true",gpu_group="g-1",node="node-1"} 1
```

The rules join `DCGM_FI_DEV_GPU_UTIL` (`40`) to the reservation row on
`UUID="GPU-aaaa"` to obtain `(gpu_group="g-1", node="node-1")`, then fan out to
the active consumer Pods in that group on `node-1`:

- `dsx:shared_gpu_util:by_consumer` reports `40` on `runner-0` and `40` on
  `runner-1`.
- `dsx:shared_gpu_util:equal_share` splits `40` across the `2` active consumers,
  reporting `20` on `runner-0` and `20` on `runner-1`.

## Exporter configuration

Follow [../setup.md](../setup.md) for Prometheus and DCGM Exporter setup, and
add these three Pod label rules to the Karta Helm values under
`exporter.metrics.labelRules`:

```yaml
exporter:
  enabled: true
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

Keep the reservation namespace (`kai-resource-reservation` by default) included
in `exporter.selection.namespaceSelector` and keep the bundled `core-pod-v1`
definition enabled under `exporter.kartaDefinitionSource.catalog`. Both are
enabled by default in [`charts/karta/values.yaml`](../../../../charts/karta/values.yaml),
giving each reservation Pod its own `dsx_workload_pod_info` row.

If terminated consumer Pods remain on the node, add an optional fourth rule so
`Succeeded` and `Failed` Pods stop receiving shares:

```yaml
      - name: pod_phase
        metrics: [dsx_workload_pod_info]
        sources: [pod]
        expression: |
          has(object.status) && has(object.status.phase) ? object.status.phase : ""
```

When using the standalone binary (`--config`), place `metrics.labelRules` at the
YAML root without the `exporter:` wrapper.

## Shared device usage is not measured usage per consumer

`DCGM_FI_DEV_GPU_UTIL` measures the physical GPU as a whole, not individual
containers or processes sharing it.

`dsx:shared_gpu_util:by_consumer` repeats the whole-device value on every active
consumer of that GPU (`40` on both `runner-0` and `runner-1` in the example).
Use it to check whether a consumer's underlying GPU is active or quiet, where a
low value means the entire shared device was quiet. Do not sum `by_consumer`
across Pods, or one physical GPU is counted once per consumer.

`dsx:shared_gpu_util:equal_share` divides the physical GPU value evenly across
the active consumers present in the group (`20` on each consumer in the
example). Summing `equal_share` across consumers conserves total device busy
time, which makes it suitable for apportioning shared GPU-hours across
workloads. Neither series measures how much compute each consumer caused. If
`runner-0` drives `40%` activity while `runner-1` sits idle on the same GPU,
both still report `40` in `by_consumer` and `20` in `equal_share`. A requested
GPU fraction is a scheduler grant or limit, not a per-consumer hardware counter.

## Files and recorded series

- [`shared-gpu-rules.yaml`](shared-gpu-rules.yaml): single-cluster rule group.
  It extends `dsx:pod_attribution:unique` from
  [`../recording-rules.yaml`](../recording-rules.yaml) with `gpu_group`,
  `gpu_uuid`, `node` and optional `pod_phase` while preserving `job` and `team`.
  Load it in place of the `dsx:pod_attribution:unique` rule in
  `../recording-rules.yaml` (keeping `dsx:workload:observed` if needed), not
  next to it. Add any other configured Pod labels to both grouping lists of that
  rule.
- [`shared-gpu-rules.cluster.yaml`](shared-gpu-rules.cluster.yaml):
  multi-cluster variant with `cluster` in every matching key.
- [`tests/`](tests/): `promtool` unit tests over synthetic series.

See [queries.md](../../../../docs/dsx-workload-exporter/queries.md#3a-gpus-shared-through-a-scheduler-reservation-pod)
for the hourly GPU-hours expression, coexistence with dedicated-GPU Pod UID
queries (`gpu_uuid=""` plus reservation-namespace exclusion) and low-activity
checks.

| Series | Meaning |
| --- | --- |
| `dsx:shared_gpu_device:candidate` | Valid reservation rows whose `gpu_uuid` starts with `GPU-`, keyed by `UUID`, `gpu_group` and `node`. Not a join key. |
| `dsx:shared_gpu_device:group` | Candidates whose `UUID` and `(gpu_group, node)` pair map one to one. Used as the join key. |
| `dsx:shared_gpu_device:ambiguous` | Candidates excluded by the one-to-one guard during reservation swaps or conflicts. |
| `dsx:shared_gpu_consumer:info` | Active consumer Pods, including those without a device mapping or utilization reading. Excludes the reservation namespace and, when `pod_phase` is configured, `Succeeded` and `Failed` Pods. |
| `dsx:shared_gpu_group:consumers` | Number of active consumer Pods per `(gpu_group, node)`. |
| `dsx:shared_gpu_util:device_by_job` | Utilization of each mapped shared device per DCGM scrape `job`, labeled with `gpu_group` and `node`. The dashboards select this series with `DCGM job (optional)`. |
| `dsx:shared_gpu_util:device` | Maximum utilization across DCGM jobs for each mapped shared device, labeled with `gpu_group` and `node`. |
| `dsx:shared_gpu_util:by_consumer` | Physical device utilization repeated on each active consumer. Do not sum across consumers. |
| `dsx:shared_gpu_util:equal_share` | Physical device utilization divided equally across active consumers in the group. |
| `dsx:shared_gpu_device:unattributed` | Mapped shared devices with no active consumer on that node. |
| `dsx:shared_gpu_group:unmapped_consumers` | Consumer groups with no usable reservation row on that node. |
| `dsx:shared_gpu_device:unmeasured` | Mapped shared devices with no current DCGM sample. |

## Grafana dashboard section

Both [`../workload-overview.json`](../workload-overview.json) and
[`../workload-structure.json`](../workload-structure.json) include a collapsed
`KAI SHARED GPUS` row at the bottom of the dashboard. Ordinary panels keep
querying raw metrics and need no recording rules. When KAI rules are absent,
expanding `KAI SHARED GPUS` shows `Unavailable` rather than zero usage.

### Prometheus rule installation

Install one of the two rule files in Prometheus:

- Use [`shared-gpu-rules.yaml`](shared-gpu-rules.yaml) when metrics in the
  backend carry no `cluster` label.
- Use [`shared-gpu-rules.cluster.yaml`](shared-gpu-rules.cluster.yaml) when
  metrics carry a `cluster` label.

Set the reservation namespace in the `dsx:shared_gpu_consumer:info` rule of
the chosen file. For example, if KAI uses `runai-reservation`, change
`namespace!="kai-resource-reservation"` to `namespace!="runai-reservation"`.
Both dashboards and the utilization rules use the Pods selected by this rule.

If you already use KAI recording rules, reapply your local settings to the
updated file and reload it before importing the dashboards. The consumer and
per-job device rules record data from their first evaluation. Earlier times
can lack consumer rows or job-specific utilization even when aggregate
utilization history exists.

Do not load both files in the same backend. For Prometheus Operator, copy the
`groups` list from the chosen file under `spec.groups` of a `PrometheusRule`
resource carrying the labels matched by the Prometheus `ruleSelector` (for
example `release: prometheus` in [`../setup.md`](../setup.md)), in a namespace
matched by `ruleNamespaceSelector`. If [`../recording-rules.yaml`](../recording-rules.yaml)
is also used, keep `dsx:workload:observed` and omit its duplicate
`dsx:pod_attribution:unique` rule so only the KAI definition runs.

### Grafana settings and overview-to-structure flow

1. Configure the Prometheus datasource in Grafana with HTTP method `POST`, as
   described in [`../setup.md`](../setup.md#grafana-and-verification).
2. Import [`../workload-overview.json`](../workload-overview.json) and
   [`../workload-structure.json`](../workload-structure.json) without changing
   their dashboard UIDs (`dsx-example-workloads` and `dsx-example-structure`).
3. Leave `Cluster` blank when using `shared-gpu-rules.yaml`. Enter one exact
   `cluster` value when using `shared-gpu-rules.cluster.yaml`. Confirm
   `exporter_job` selects the Karta exporter job. Select the DCGM scrape job
   with `DCGM job (optional)`. Both dashboards use that job for utilization
   and telemetry status, and preserve it when opening Structure.
4. Keep `GPU device` set to `All` in `Workload Overview` when filtering
   `namespace` to tenant namespaces. To select a specific shared GPU, include
   the reservation namespace in `namespace` so Grafana can discover its UUID
   from DCGM. Keeping `GPU device` at `All` also keeps unmapped consumer groups
   visible in the workload count and table.
5. Expand `KAI SHARED GPUS` in `Workload Overview` to inspect distinct shared
   physical GPUs (counted once per cluster and GPU UUID), consumer workloads,
   active consumer Pods (excluding reservation Pods), the workload table
   comparing whole-device utilization against estimated equal share, time-series
   histories, and the coverage diagnostics table (`ambiguous_mapping`,
   `unmapped_consumers`, `missing_telemetry` and `unattributed_device`).
6. Select a workload name in `KAI shared GPUs by consumer workload` to open
   `Workload Structure` with `datasource`, `cluster`, `namespace` and
   `workload_uid` preserved. Expand `KAI SHARED GPUS` in `Workload Structure`
   to inspect each active consumer Pod, its mapped physical GPU (or `Unmapped`),
   the total `Group consumers` count on that sharing group (including peer
   workloads on the same GPU), whole-device utilization, estimated equal share,
   and per-Pod histories.

In both consumer tables, `Status` explains missing or out-of-range readings
and missing or ambiguous mappings. A missing value in a utilization column
displays as `Unavailable`. When no row has a usable reading, Grafana omits
both utilization columns and keeps the rows and their statuses.

## Scope limits and validation

The rules expect `DCGM_FI_DEV_GPU_UTIL` in percent (`0` to `100`).
[DCGM Exporter 4.9.0](https://github.com/NVIDIA/dcgm-exporter/releases/tag/4.9.0)
defaults to `DCGM_FI_DEV_GPU_UTIL_RATIO` (`0` to `1`). For that metric, replace
`DCGM_FI_DEV_GPU_UTIL` in the chosen file's `device_by_job` rule with
`100 * DCGM_FI_DEV_GPU_UTIL_RATIO`. Use physical-device samples rather than
derived virtual-GPU process metrics.

Multi-device fractional Pods (`runai-gpu-group/<id>` per device) and MIG
instances are out of scope. Reservation annotations that do not start with
`GPU-` (such as device indices or MIG identifiers) stay unmapped and surface in
`dsx:shared_gpu_group:unmapped_consumers`. Both reservation and consumer rows
must derive `node` from `spec.nodeName`.

Live cluster checks verified the `KAI SHARED GPUS` dashboard panels, Grafana
`POST` datasource queries, overview-to-structure workload links, multi-Pod
fractional GPU sharing, and `Unavailable` rendering for unmeasured devices on
Kubernetes 1.36.5 with NVIDIA Run:ai 2.26.50 (`runai-reservation` reservation
Pods), NVIDIA RTX PRO 6000 Blackwell Server Edition GPUs (driver 580.178.04),
DCGM Exporter 4.8.2 (`4.5.3-4.8.2-distroless`), Prometheus 3.10.0, Grafana
12.2.1, and `dsx-workload-exporter` built from this checkout.

A live check on Kubernetes 1.35.9 with NVIDIA L4 GPUs (driver 580.178.04)
used two separate idle Jobs sharing one physical GPU, with the same Run:ai,
DCGM Exporter, Prometheus and Grafana versions listed above. Overview counted
the GPU once and showed both workloads. Following each rendered workload link
opened Structure with only that Job's Pod on the same GPU. Both tables showed
`0.0%` and `Measured` for the idle Jobs. The temporary Jobs, Pods and GPU
reservation were removed after the check.

The `promtool` query suite also covers multi-workload sharing, consumer
replacement, missing or ambiguous mappings, and multi-cluster name reuse
(`promtool` 3.5.0).

Validate all example rule, dashboard import and PromQL query checks from the
repository root:

```sh
make promtool-check
make test-exporter-dashboards
make test-exporter-dashboard-queries
```

Or run an installed `promtool` directly:

```sh
promtool check rules --lint-fatal \
  dsx-workload-exporter/examples/grafana/kai/shared-gpu-rules.yaml \
  dsx-workload-exporter/examples/grafana/kai/shared-gpu-rules.cluster.yaml
promtool test rules \
  dsx-workload-exporter/examples/grafana/kai/tests/shared-gpu.test.yaml \
  dsx-workload-exporter/examples/grafana/kai/tests/edge-cases.test.yaml \
  dsx-workload-exporter/examples/grafana/kai/tests/multicluster.test.yaml
```
