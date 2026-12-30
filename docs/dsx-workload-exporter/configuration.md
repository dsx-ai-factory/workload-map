---
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation
title: DSX Workload Exporter Configuration
sidebar-title: Configuration
description: Look up Helm values, selection rules, metric labels, and standalone configuration options for the DSX workload exporter.
---

The DSX workload exporter uses these settings to select workloads and Pods,
label their metrics, and expose the results to Prometheus. Configure it with
Helm values or run the binary with a standalone configuration file.
For the Helm install command, refer to [Installation](installation.md).

## Helm Values

The exporter is disabled by default. These Helm values enable it and select
Deployment roots in the `workloads` namespace.

```yaml
exporter:
  enabled: true
  selection:
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: workloads
    includeRootResources:
      - apiGroups: ["apps"]
        apiVersions: ["v1"]
        resources: ["deployments"]
```

A Pod owned by the `trainer` Deployment through its ReplicaSet is attributed
to `trainer` in `workloads`. A Job in the same namespace and a Deployment in
`staging` fall outside this selection. The exporter runs independently of the
Karta Operator. For chart defaults, refer to [`values.yaml`](https://github.com/dsx-ai-factory/workload-map/blob/main/charts/karta/values.yaml).

[Selection](#selection) | [Metrics](#metric-output) | [Scraping](#metric-delivery) |
[Deployment and access](#deployment-and-permissions) | [High availability](#high-availability) |
[Tuning](#advanced-tuning-and-profiling) | [Standalone binary](#standalone-binary-and-precedence)

## Selection

| Under `exporter.selection` | Default | Effect |
| --- | --- | --- |
| `namespaceSelector` | Excludes `kube-system`, `kube-public`, `kube-node-lease` | Matches Namespace labels. Set `matchExpressions: []` to clear the exclusions. |
| `includeRootResources` | `[]` (all types) | Lists which API types can be workload roots. |
| `excludeRootResources` | Core ConfigMaps and Secrets, all versions | Excludes root types. Set `[]` to clear the exclusions. |
| `rootSelectors` | `[]` | Matches root labels for all types or for one API version and kind. |
| `podSelector` | `{}` | Matches Pod labels for Pod attribution rows. |
| `ignoredOwnerKinds` | `[]` | Stops before an owner of one of these types. |
| `requiredWatchKinds` | `[]` | Requires watches for these types. Readiness waits for them to synchronize. |

A Pod attribution row requires both the root and the Pod to match. Workload
status covers the full workload. Excluding a root does not promote its children
to roots. Namespace selection applies to namespaced observation. RBAC controls
authorization.

Resource rules match group, version and plural resource. Entries are alternatives;
all three fields must match within an entry. Each field needs a nonempty list.
`"*"` is a wildcard and `""` is the core API group. Exclusions win. Selectors,
malformed rules and unknown catalog names are validated before observation.

### Definition Sources and Owner Boundaries

| Under `exporter.kartaDefinitionSource` | Default | Effect |
| --- | --- | --- |
| `catalog.enabled` | `true` | Loads bundled definitions. |
| `cluster.enabled` | `true` | Watches cluster Karta definitions. |
| `catalog.include`, `catalog.exclude`, `cluster.include`, `cluster.exclude` | `[]` | Filters definitions by name within each source. |
| `enableExperimental` | `false` | Allows definitions with `spec.experimental: true` from either source. |

Source filters apply before precedence. Empty includes select all definition
names; exclusions win. A selected cluster Karta overrides the catalog for the
same group/kind. Cluster ties use oldest creation time, then name. Catalog ties
use Kubernetes version priority, then name. A source or selected-definition
error is not absence and does not trigger fallback.

Experimental definitions are excluded from both sources by default. To allow
them, add this to the Helm values file:

```yaml
exporter:
  kartaDefinitionSource:
    enableExperimental: true
```

An explicit `include` does not bypass this setting. The gate applies before version
and source selection. An excluded experimental cluster Karta can therefore reveal
a stable cluster or catalog definition. Exclusion is not a source failure.
Changing a cluster Karta's `spec.experimental` flag refreshes selection and
requeues affected workloads. Definitions that omit the flag are stable.

Cluster watching requires the Karta CRD, even when no Karta objects exist. Bundled definitions provide built-in workload support without those objects.

`ignoredOwnerKinds` contains exact GVK strings, such as
`example.com/v1/PlatformWrapper`. Traversal stops before that owner. The last
verified object below it becomes the root. A definition on an intermediate owner
does not stop traversal. Missing owners below the boundary still fail.
`requiredWatchKinds` uses the same format and adds watched kinds, including types
that have no selected definition or Pods yet.

Each entry in either list is `group/version/Kind`, or `version/Kind` for core
types. The group must be a DNS-1123 subdomain and the version a DNS-1035 label.
The kind must be a valid Kubernetes kind, as for a CRD kind: letters, digits, and
inner hyphens, starting with a letter. Startup stops on
the first malformed entry with an error that names the setting and the entry's
position in the list, such as `selection.requiredWatchKinds[2]: invalid kind
"apps/v1/Deployment!"`. Surrounding whitespace is trimmed and repeated entries
are dropped.

### Root Label Filters

Use one `rootSelectors` list for global and kind-specific filters. An entry
without `apiVersion` and `kind` applies to every root. Set both fields to limit
an entry to one exact API version and kind:

```yaml
exporter:
  selection:
    rootSelectors:
      - selector:
          matchLabels:
            environment: production
      - apiVersion: scheduling.example.org/v1
        kind: Workload
        selector:
          matchLabels:
            app.kubernetes.io/managed-by: example-platform
```

A Deployment must have `environment=production`. A Workload of the specified
kind must also have `app.kubernetes.io/managed-by=example-platform`. Every
applicable filter must pass. An empty list adds no filtering.

Both type fields must be set or both omitted. Duplicate entries for the same
version and kind, including a second global entry, are rejected. Filters apply
to roots and association targets, not intermediate owners. Label changes
re-evaluate selection. These filters do not change RBAC or remove objects from
the watch cache.

## Metric Output

| Under `exporter.metrics` | Default | Effect |
| --- | --- | --- |
| `workloadSelector` | `{}` | Selects roots that publish status and creation time. Pod info remains. |
| `excludeStatuses` | `[Suspending, Resuming]` | Omits these status gauges. Set `[]` to emit all nine phases. |
| `labelRules` | `[]` | Computes labels for Pod info or workload status. |
| `podWorkloadAssociation` | `null` | Associates a bare Pod's metric identity with a workload in its namespace. |

### Metric Delivery

| Under `exporter` | Default | Effect |
| --- | --- | --- |
| `serviceMonitor.enabled` | `false` | Creates a ServiceMonitor for an existing Prometheus Operator. |
| `serviceMonitor.additionalLabels` | `{}` | Labels used by Prometheus to select the ServiceMonitor. |
| `serviceMonitor.interval`, `serviceMonitor.scrapeTimeout` | `""` | Empty values inherit Prometheus settings. Use durations such as `30s` and `10s`. |
| `metricsPort` | `8080` | The listener, container, probe, and Service share this port. It must be an integer from 1 through 65535. |
| `service.annotations` | `{}` | Adds annotations to the metrics Service. |

Only Prometheus pull is wired into the current runtime. `/metrics`, `/healthz`
and `/readyz` share the listener. Native OTLP push is unsupported. A separately
configured OTel Collector can scrape `/metrics` and forward to an OTLP backend.
The endpoint has no built-in authentication. The chart does not provide a
NetworkPolicy; configure network access for your monitoring system.

The Service publishes unready addresses so diagnostics remain reachable during
watch failures. Readiness still requires healthy inventory and synchronized
required watches. Scrape each exporter endpoint separately rather than a single
load-balanced address when comparing replicas. Scrape success does not establish
[observation validity](https://github.com/dsx-ai-factory/workload-map/blob/main/docs/keps/0001-metrics-exporter/README.md#reading-observation-validity).

#### Prometheus Operator

If Prometheus Operator and its ServiceMonitor CRD are already installed, enable
`exporter.serviceMonitor.enabled`. The chart creates a ServiceMonitor in the
exporter's namespace, selecting its Service and named `metrics` port. It does
not install Prometheus Operator, Prometheus or their CRDs.

The ServiceMonitor sets `honorLabels: true`. The exporter's `namespace` label is
the workload's namespace, and it must not be replaced by the namespace of the
exporter Pod. Without it, Prometheus moves the value to `exported_namespace`.
Series without their own `namespace`, such as Go runtime metrics, keep the
exporter Pod's namespace. If you write your own ServiceMonitor, set
`honorLabels: true`. In a Prometheus `scrape_config`, set `honor_labels: true`.
The Prometheus resource must not set `overrideHonorLabels: true`, which makes
the Prometheus Operator ignore `honorLabels` on every ServiceMonitor.

Prometheus must select the ServiceMonitor's namespace and labels through
`serviceMonitorNamespaceSelector` and `serviceMonitorSelector`. For example,
if its selector requires `release: prometheus`, use:

```yaml
exporter:
  serviceMonitor:
    enabled: true
    additionalLabels:
      release: prometheus
```

Use the label required by your Prometheus installation. Creating a ServiceMonitor
does not configure a standalone Prometheus server. See
[Prometheus Operator discovery](https://prometheus-operator.dev/docs/platform/troubleshooting/#troubleshooting-servicemonitor-changes).

### Status Phases

`excludeStatuses` removes phases from `dsx_workload_status`. The default omits
`Suspending` and `Resuming`, reducing each workload's status gauges from nine to
seven. Sandbox is the only bundled definition that maps these transitions.
To observe Sandbox transitions or custom definitions that use these phases,
remove them from the exclusion list.

Set `excludeStatuses: []` to emit all nine phases, or provide a list that replaces
the default exclusions. In a Helm values file, use `exporter.metrics.excludeStatuses`.

```yaml
exporter:
  metrics:
    excludeStatuses: []
```

Names are case-sensitive: `Initializing`, `Running`, `Completed`, `Failed`,
`Degraded`, `Suspended`, `Suspending`, `Resuming` and `Undefined`. Unknown names
fail startup. Each enabled phase remains a zero-or-one gauge. Exclusions affect
only metric output; status evaluation and observation health are unchanged.

### Configured Labels

`labelRules` targets only `dsx_workload_pod_info` and `dsx_workload_status`.
Sources are `workload` and `pod`; status accepts only `workload`. Each expression
receives the full supplied object in `object`, without Kubernetes calls or
mutation. There are no evaluation event filters or first-value caching modes.

```yaml
exporter:
  metrics:
    labelRules:
      - name: team
        metrics: [dsx_workload_pod_info, dsx_workload_status]
        sources: [workload]
        expression: |
          has(object.metadata.labels) && "example.com/team" in object.metadata.labels
            ? object.metadata.labels["example.com/team"] : ""
```

For a Job root, the evaluator receives `{"object": <full Job object>}`. Its
relevant fields are:

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: train
  namespace: workloads
  labels:
    example.com/team: research
```

The expression returns `"research"`, producing `team="research"`.
To read a Pod's scheduler instead, use `metrics: [dsx_workload_pod_info]`,
`sources: [pod]` and `expression: object.spec.schedulerName`. The evaluator then
receives the full Pod, not its workload root.

Rules run in list order. Within a rule, the first nonempty source value wins.
The last successful rule for a duplicate label name wins. An empty rule result
does not erase an earlier rule's value. Source errors remain reported even when
a fallback succeeds. Runtime can retain the entire previous Pod or status result
as invalid after a label error; successful labels are not independently published.
With no prior value, the affected output can be absent.

Rules can add any valid custom label. A nonempty rule value also replaces an
unprotected built-in label, such as `component`, `component_instance` or
`replica_group_id`. Empty results keep the inferred value.

The collector preserves these names when they are built-in labels of the metric:

| Purpose | Protected labels |
| --- | --- |
| Identity and joins | `namespace`, `workload_name`, `workload_uid`, `workload_group`, `workload_version`, `workload_kind`, `pod_name`, `pod_uid` |
| Evaluation result | `phase`, `owner_resolution`, `observation_valid`, `karta`, `karta_source` |
| Collection health | `scope`, `resource_group`, `resource_version`, `resource_kind`, `reason` |

Protection applies to built-in collisions. For example, `phase` cannot replace
the status metric's phase, but it can be a custom label on Pod info.
This rule reads the Pod's `platform.example.com/role` label. A value of
`worker` produces `component="worker"`. Pods without that label keep their
inferred component.

```yaml
exporter:
  metrics:
    labelRules:
      - name: component
        metrics: [dsx_workload_pod_info]
        sources: [pod]
        expression: |
          has(object.metadata.labels) &&
          "platform.example.com/role" in object.metadata.labels
            ? object.metadata.labels["platform.example.com/role"] : ""
```

Names starting with `__` are rejected. Syntax, statically known result-type and expression-size errors reject
startup. Dynamic type, result-size and cost errors happen during evaluation and
do not stop the process. See the [resolver](https://github.com/dsx-ai-factory/workload-map/blob/main/dsx-workload-exporter/pkg/labelresolver/README.md).

### Workload Metrics and Pod Association

Some platforms create bare Pods and a separate workload object that refers back
to them. For example, Pod `worker-0` has UID `pod-123` and label
`platform.example.com/workload-name=train-a`. Workload `train-a` is in the same
namespace and has an owner reference naming Pod `worker-0` with UID `pod-123`.
Neither object has a controller owner. Both carry the labels
`environment=production` and `app.kubernetes.io/managed-by=example-platform`.

Association is disabled by default. The target type must already exist and have
a selected Karta definition. It must pass resource and object selection. The
exporter checks its owner references against the Pod's name and current UID.
A Job-owned Pod keeps its normal Job root. The exporter uses the existing
full-object watch cache, makes no per-Pod GET and changes no owner references.

The resulting Pod row uses the Workload's UID as `workload_uid` and keeps
`pod_uid="pod-123"`. Its workload identity and `sources: [workload]` expressions
use the target Workload. `sources: [pod]` expressions still receive the Pod.
Component inference uses the physical ownership tree. Pod and target updates
re-check the association.

`workloadSelector` selects roots that publish status and creation time.
It defaults to all roots and does not remove Pod info. In this example, only
the bare Pods carry the workload-name label, so their extra workload rows are
suppressed. The target Workload still publishes its own rows.

Filtering and association are independent. A missing or invalid target leaves
Pod info under the original Pod UID with `observation_valid="false"` and a
health row with reason `unresolved_owner`. Restoring a valid target clears the
failure. A failed target watch immediately invalidates existing associations.
The last known target UID may remain until the next Pod reconciliation falls
back to the Pod UID. Watch recovery requeues affected Pods.

#### Complete Helm Values for Pod Association

This example combines association, root filtering and a
[component label rule](#configured-labels). Replace the API type, labels and
namespace with those used by your platform. Both Pods and targets must have
`environment=production` and `app.kubernetes.io/managed-by=example-platform`.
Only the Pods carry `platform.example.com/workload-name`.

The workload CRD, its controller and its Karta definition must already be
installed; the exporter chart does not install them. Save these values as
`pod-association-values.yaml`:

```yaml
operator:
  enabled: false
exporter:
  enabled: true
  selection:
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: workloads
    rootSelectors:
      - selector:
          matchLabels:
            environment: production
      - apiVersion: scheduling.example.org/v1
        kind: Workload
        selector:
          matchLabels:
            app.kubernetes.io/managed-by: example-platform
  metrics:
    workloadSelector:
      matchExpressions:
        - key: platform.example.com/workload-name
          operator: DoesNotExist
    podWorkloadAssociation:
      podSelector:
        matchLabels:
          app.kubernetes.io/managed-by: example-platform
        matchExpressions:
          - key: platform.example.com/workload-name
            operator: Exists
      target:
        apiVersion: scheduling.example.org/v1
        kind: Workload
        nameFromLabel: platform.example.com/workload-name
    labelRules:
      - name: component
        metrics: [dsx_workload_pod_info]
        sources: [pod]
        expression: |
          has(object.metadata.labels) &&
          "platform.example.com/role" in object.metadata.labels
            ? object.metadata.labels["platform.example.com/role"] : ""
```

From this checkout, use an exporter image built from the same checkout:

```sh
helm upgrade --install workload-exporter ./charts/karta \
  --namespace monitoring --create-namespace \
  -f pod-association-values.yaml \
  --set exporter.image.repository=ghcr.io/example/dsx-workload-exporter \
  --set-string exporter.image.tag=YOUR_TAG
```

Replace the image placeholders. For an existing release, keep its release name,
namespace, values and operator setting. The example disables the operator.
See [installation](installation.md) for image and scrape setup.

### Submitter Admission

Optional caller capture is separate from the exporter. Its admission policy,
Helm settings and annotation extraction example are documented in
[submitter capture](https://github.com/dsx-ai-factory/workload-map/blob/main/docs/design/metrics-exporter/submitter-capture.md). It is disabled
by default and is not needed for the exporter installation guide.

## Deployment and Permissions

| Under `exporter` | Default | Effect |
| --- | --- | --- |
| `rbac.workloadRules` | All API groups and resources | Grants workload read access, including Secrets. Set explicit rules to limit access. |
| `resources` | Requests: `500m` CPU, `512Mi` memory. Limits: `2` CPU, `4Gi` memory. | Sizes the exporter container. Watch count, object size and scrape frequency affect usage. |
| `image.repository` | `ghcr.io/dsx-ai-factory/workload-map/dsx-workload-exporter` | Exporter image repository. |
| `image.tag`, `image.pullPolicy` | `""`, `IfNotPresent` | An empty tag uses the chart appVersion. The pull policy can be `Always`, `IfNotPresent`, or `Never`. |
| `nodeSelector`, `affinity`, `tolerations` | `{}`, `{}`, `[]` | Places the exporter Pod. When the chart value `inheritGlobalScheduling` is `true`, an empty `affinity` or `tolerations` uses `global.affinity` or `global.tolerations`. |
| `podLabels`, `podAnnotations` | `{}` | Adds Pod metadata. Selector labels and `checksum/config` are reserved. |

The default workload ClusterRole grants `list` and `watch` on every API
group/resource, including Secrets. Runtime exclusions do not reduce these grants.
Replace `exporter.rbac.workloadRules` with the roots and all intermediate owners
you need. For Deployment attribution this includes Deployments and ReplicaSets;
for JobSet it includes JobSets and Jobs. Pod, Namespace and enabled cluster-Karta
reads are separate built-in rules. RBAC rules use no API version field.

Match the workload rules to the kinds selected by `kartaDefinitionSource` and
`selection.requiredWatchKinds`. For example, the default catalog selects Jobs.
Grant access to `batch/jobs` or narrow the definition selection to the kinds
the exporter should watch.

The chart creates a direct ClusterRoleBinding to the exporter's ServiceAccount.
It does not configure ClusterRole aggregation. Namespace selectors restrict
observation, not authorization. Adding a narrow RoleBinding does not remove the
existing cluster-wide grant.

The exporter runs one replica by default, with its own ServiceAccount. To run
more, refer to [High Availability](#high-availability). Global
`imagePullSecrets` applies to it. `global.fipsMode` also controls the exporter;
see [FIPS modes](../configuration/karta-operator/run-in-fips-mode.md#set-the-mode). Operator settings such as `replicaCount`,
`resources`, `ports`, `serviceAccount`, `extraArgs` and `podAnnotations` do not
configure the exporter. `fullnameOverride` changes its resource-name prefix.

For an unreleased checkout, set `image.repository` and `image.tag` to an image
built from that checkout and accessible to cluster nodes. The chart appVersion
does not guarantee that an exporter image has been published. See
[development](https://github.com/dsx-ai-factory/workload-map/blob/main/dsx-workload-exporter/README.md#development) for build commands.

Helm writes the runtime settings to a ConfigMap and mounts its file at
`/etc/dsx-workload-exporter/config.yaml`. It uses the same groups as a
standalone file. A change to the ConfigMap checksum rolls the Pod. The
exporter reads the file at startup.

### Watches and Owner Reads

The controller watches Pods, selected definition kinds and required kinds.
Discovery asks its reader for missing owner metadata. The reader acquires shared
metadata watch coverage for those ancestors. Evaluated roots use full-object
coverage. A replacement full-object watch must synchronize before replacing the
metadata watch. Denied LIST/WATCH is not silently replaced by GET-only observation.
See the [controller flow](https://github.com/dsx-ai-factory/workload-map/blob/main/dsx-workload-exporter/pkg/controller/README.md).

Kubernetes may warn when a watched API version is deprecated. The exporter logs
each distinct API warning once per process. Select a Karta definition using the
supported API version to address the warning. Enabling the catalog does not
replace a deprecated version selected by a cluster definition.

## High Availability

By default, one exporter Pod serves every series. When that Pod restarts, no
Pod serves the Pod and workload series until a new Pod synchronizes its watches.
To keep them available, run more than one replica with leader election. The
replicas elect one holder through a Kubernetes Lease.

The following values set the replicas and the election.

| Under `exporter` | Default | Effect |
| --- | --- | --- |
| `replicas` | `1` | Sets the number of exporter Pods. A value above `1` requires `leaderElection.enabled`. |
| `leaderElection.enabled` | `false` | Elects one Pod to serve the Pod and workload series. |
| `leaderElection.leaseDuration` | `15s` | Sets how long a standby waits after the last renewal before it takes the Lease. Use whole seconds. |
| `leaderElection.renewDeadline` | `10s` | Sets how long the holder serves the series after its last renewal of the Lease. It must be shorter than `leaseDuration` and longer than 1.2 times `retryPeriod`. |
| `leaderElection.retryPeriod` | `2s` | Sets how often each Pod tries to take or renew the Lease. |

The following values run two replicas with the default timings.

```yaml
exporter:
  replicas: 2
  leaderElection:
    enabled: true
```

The chart names the Lease after the exporter, for example
`dsx-workload-exporter`, in the release namespace. It creates a Role and
RoleBinding that grant `create` on Leases, and `get` and `update` on that Lease
only. Each Pod uses its name, from the `POD_NAME` environment variable, as its
identity in the Lease. To keep one node failure from stopping both Pods, set
`affinity` to spread them across nodes.

Every replica watches the cluster and keeps its cache current. Readiness does
not depend on the Lease. Both Pods can become ready, and rolling updates finish.
A Pod campaigns for the Lease only after it is ready and has published the Pod
and workload series for its startup work. Startup work is the work queued when
the Pod became ready and the work queued while it finished that. It also
includes the work these queue in turn, and Pods whose owners it starts to watch
on demand, which can list after the Pod is ready. Later watch events do not
delay the campaign, so the new holder can still have some of them queued. A Pod
that is still starting does not take over from a Pod with a complete cache. A
Pod that loses the Lease keeps its watches and campaigns again.

The following table lists what each Pod serves on `/metrics`.

| Series | Lease holder | Standby |
| --- | --- | --- |
| `dsx_workload_pod_info`, `dsx_workload_status`, `dsx_workload_created_timestamp_seconds` | Served | Not served |
| `dsx_exporter_observation_valid` | Served for its own watches | Served for its own watches |
| `dsx_exporter_leader` | `1` | `0` |
| `dsx_workload_exporter_build_info`, Go runtime, process, API client, and work queue metrics | Served | Served |

Both Pods answer `/metrics` with HTTP 200. Keep the Service and ServiceMonitor
as they are, and scrape both Pods. In steady state, Prometheus receives one copy
of the Pod and workload series. Readiness and `/metrics` on a standby report its
own watches.

### Handover

When the holder shuts down, for example during a rolling update, it stops
serving the Pod and workload series and then releases the Lease. The first Pod
to try next takes it. A standby tries every 1 to 2.2 times `retryPeriod`, and a
Pod that has just finished its startup work tries within a second. The new holder
serves the series from its cache on the next scrape. During a rolling update,
the new holder is often a Pod that the update has just started, and the series
return after Prometheus discovers and first scrapes that Pod, a few seconds
later.

When the holder stops without releasing the Lease, for example after a node
failure, a standby takes the Lease on its first retry after `leaseDuration`
expires. Until then, no Pod serves the series. When the holder's container
restarts in the same Pod, for example after a crash, the new process has the
same identity. It takes the Lease back after it has finished its startup work,
without waiting for `leaseDuration`. A shorter `leaseDuration` shortens the gap after a node
failure. It also needs a shorter `renewDeadline`, and the holder then stops
serving sooner when the API server is slow.

The holder serves the series for at most `renewDeadline` after it sent its last
successful renewal, even while a later renewal or the release is still waiting
for the API server. The deadline is shorter than `leaseDuration`, so the holder
stops before another Pod can take the Lease. A holder process that was paused
stops serving as soon as it resumes. Leader election does not guarantee a single
holder. A clock that runs slow, or a virtual machine that was suspended, can
cause a short overlap, in which two Pods serve the same series.

The Pod and workload series carry the serving Pod's `pod` and `instance` target
labels. After a handover, the new holder starts new series. Aggregations that
drop these labels, such as those in [Query Examples](queries.md), show the
handover as a short gap.

To alert when no Pod holds the Lease, or when more than one Pod does, use the
`DSXExporterNoLeader` and `DSXExporterSeveralLeaders` rules in the
[example alerts](https://github.com/dsx-ai-factory/workload-map/blob/main/dsx-workload-exporter/examples/grafana/alerting-rules.yaml).
Both rules group by `cluster`, `namespace`, and `job`, so each cluster in one
backend needs its own holder. `DSXExporterNoLeader` needs at least one exporter
Pod that Prometheus scrapes. When no exporter Pod reports, for example after all
of them are gone, the rule has no series to evaluate and does not fire. Alert on
the exporter's scrape targets separately, for example on its `up` series.
Without leader election, the exporter does not serve `dsx_exporter_leader`, and
these rules do not fire.

## Advanced Tuning and Profiling

| Under `exporter.tuning` | Default | Effect |
| --- | --- | --- |
| `workers.default` | `4` | Sets the default concurrency for each Pod and workload queue. |
| `workers.pods`, `workers.workloads` | `0`, `0` | Overrides Pod or workload worker counts. Zero inherits `workers.default`. |
| `apiClient.qps`, `apiClient.burst` | `20`, `40` | Sets the shared Kubernetes API request rate and burst. |
| `apiClient.requestTimeout` | `30s` | Bounds resource discovery and each LIST page. |
| `goMemoryLimit` | `auto` | Sets the Go runtime's soft memory limit. An empty string or `null` leaves `GOMEMLIMIT` unset. |
| `pprof.enabled`, `pprof.port` | `false`, `6060` | Serves Go pprof at `127.0.0.1:<port>` in the Pod. The port must be an integer from 1 through 65535. Use `kubectl port-forward` to connect. |

The worker counts apply independently to each queue. API requests share one
rate limiter across queues.

With `goMemoryLimit: auto`, Helm sets the Go soft memory limit to 90% of
`resources.limits.memory`. The chart accepts Kubernetes memory quantities that
fit in 64-bit bytes. An absent or zero container limit leaves `GOMEMLIMIT`
unset. The remaining 10% allows for memory outside the Go runtime.

For a fixed limit, specify `M` or `G` for decimal units, or `Mi` or `Gi` for
binary units. Use up to three decimal places. Helm rounds fractional bytes up.
The allowed range is `1Mi` through `1024Gi`, inclusive. For example, `goMemoryLimit: 512Mi` sets `GOMEMLIMIT` to `536870912` bytes.

Near the soft limit, Go spends more CPU on garbage collection, up to about half
the available CPU time. A live working set can exceed the soft limit and
eventually the container limit, which can trigger an OOM kill. If memory stays
at the limit while CPU rises, increase `resources.limits.memory`. With `auto`,
the Go limit follows.

### Label Evaluation Limits

The exporter bounds the cost of each CEL label evaluation, the expression
length and the returned string.

| Under `exporter.metrics.labelEvaluationLimits` | Default | Effect |
| --- | --- | --- |
| `costLimit` | `10000` | CEL cost units per evaluation. |
| `maxExpressionBytes` | `4096` | Maximum expression size in bytes. |
| `maxResultBytes` | `1024` | Maximum returned string size in bytes. |

## Standalone Binary and Precedence

Use `selection`, `metrics`, `tuning` and `kartaDefinitionSource` at the YAML
root. A standalone file omits the Helm `exporter` wrapper. For example, this
file starts two Pod workers and eight workload workers.

```yaml
tuning:
  workers:
    pods: 2
    workloads: 8
```

For a standalone process, set the memory limit with `GOMEMLIMIT` and configure
profiling with `--pprof-bind-address`. Helm uses `tuning.goMemoryLimit` and
`tuning.pprof` to set them on the exporter container. Keep chart settings such as the image,
placement and RBAC in the Helm values file. Unknown YAML keys fail startup.
Selectors, definition sources and `metrics.excludeStatuses` use YAML only.

Explicit flags override environment variables, then YAML, then binary defaults.
An empty numeric override is an error. `--config=""` skips an environment-provided
path. Zero CEL limits use the defaults above; negative limits are rejected.

| YAML key | Flag | Environment variable suffix |
| --- | --- | --- |
| Config path | `--config` | `CONFIG` |
| `tuning.workers.default` | `--workers` | `WORKERS` |
| `tuning.workers.pods` | `--pod-workers` | `POD_WORKERS` |
| `tuning.workers.workloads` | `--workload-workers` | `WORKLOAD_WORKERS` |
| `tuning.apiClient.requestTimeout` | `--request-timeout` | `REQUEST_TIMEOUT` |
| `tuning.apiClient.qps` | `--api-qps` | `API_QPS` |
| `tuning.apiClient.burst` | `--api-burst` | `API_BURST` |
| `metrics.labelEvaluationLimits.costLimit` | `--label-eval-cost-limit` | `LABEL_EVAL_COST_LIMIT` |
| `metrics.labelEvaluationLimits.maxExpressionBytes` | `--label-eval-max-expression-bytes` | `LABEL_EVAL_MAX_EXPRESSION_BYTES` |
| `metrics.labelEvaluationLimits.maxResultBytes` | `--label-eval-max-result-bytes` | `LABEL_EVAL_MAX_RESULT_BYTES` |

All suffixes use the `DSX_WORKLOAD_EXPORTER_` prefix. The listener is a separate
flag, `--metrics-bind-address`, default `:8080`; it has no YAML or environment
setting. `--version` prints the binary version.
`--pprof-bind-address` serves Go pprof profiles on a separate listener. It is
empty by default, which disables them; bind it to localhost.

Binary defaults match runtime values above except namespace and resource
selection: the binary selects all namespaces and excludes no root types.
The Helm namespace and ConfigMap/Secret exclusions are chart defaults.
