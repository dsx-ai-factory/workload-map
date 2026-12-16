<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Unified Workload Discovery: Planned Pull Requests

This page lists the pull requests that build the [unified workload discovery design](high-level-design.md), one per sub-issue of [issue #805](https://github.com/dsx-ai-factory/workload-map/issues/805). Each entry has the scope, a Done when checklist, the labels, and the entries it needs first. The [Delivery Plan](high-level-design.md#delivery-plan) table in the design summarizes them.

The entries are drafts for review. (D) and (1) to (12) refer to other entries on this page; they become issue links when the sub-issues are filed. The Helm chart is (12) so the other numbers match the epic.

---

## (D) Unified discovery: design

Labels: enhancement, area/discovery

Agree on the high-level design before building the unified controller.

Done when:

- [ ] PR #806 (docs/design/unified-workload-discovery/high-level-design.md) is approved and merged.
- [ ] Every open question in the design names the sub-issue that settles it.
- [ ] #805 lists the implementation work and its dependencies.

Part of #805. Design: #806.

---

## (1) Unified discovery: shared discovery library

Labels: enhancement, area/discovery

Move the exporter's discovery into a library that the controller, kli and Headlamp share, so every tool maps each Pod to the same root.

Done when:

- [ ] The library maps each Pod to its topmost owner with the exporter's rules: it skips configured wrapper kinds, waits for an owner created after its Pod instead of picking a wrong root, and never invents a root for a missing owner.
- [ ] Owners are read from watched caches, with metadata-only watches started the first time a kind is seen. No API call per Pod.
- [ ] It keeps the merged owner tree for each root, not only the root and the Pods. A Pod can be an intermediate owner, as in a LeaderWorkerSet.
- [ ] It reacts to Pod changes that can move a Pod to another workload, and to changes in the Pod fields the tree stores (phase, node, device use).
- [ ] It finds a changed owner's descendants directly, without rescanning the namespace.
- [ ] One function decides which owner the climb follows, and the resolver, the change filter and the descendant lookup all use it.
- [ ] Unit tests cover missing owners, late owners, wrapper kinds, re-parented owners, deletions and the LeaderWorkerSet chain.

Needs (D). Part of #805. Design: #806, "Discovery: From Each Pod to Its Root Workload".

---

## (2) Unified discovery: in-memory workload tree

Labels: enhancement, area/discovery

Build the store that discovery and the Karta enricher write to and every consumer reads, so the tree is built once per cluster.

```go
type Tree interface {
	Reader
	Notifier
	Discovery() DiscoveryWriter
	Karta() KartaWriter
}
```

Done when:

- [ ] Entries are immutable snapshots keyed by root UID, with a revision bumped on every change. Readers take no locks.
- [ ] Each writer gets only its own interface: discovery owns owners, Pods and parent links; the Karta enricher owns Karta results and Pod-less workloads.
- [ ] `KartaWriter.SetResult` takes the revision it evaluated and returns `ErrStaleRevision` when the entry has changed since.
- [ ] Subscribers get key-only events that collapse per key, with `Next`, `Done` and `Retry`, and can ignore their own source.
- [ ] `Ready` and `WaitReady` turn true once discovery has rebuilt the tree after a start.
- [ ] Open question 1 (workloads with no Pods when Karta is off), open question 3 (saving the tree) and open question 7 (separated or combined build) are decided and recorded in the design.

Needs (1). Part of #805. Design: #806, "The In-Memory Workload Tree" and "Building the Tree: Separated or Combined".

---

## (3) Unified discovery: controller skeleton

Labels: enhancement, area/discovery

Add the controller that runs discovery, the tree and the consumers, so consumers can be turned on one at a time.

Done when:

- [ ] A new binary and image run discovery and the tree, with each consumer on or off by configuration. A consumer that is off does not start. Example manifests are enough to run it; the chart comes in (12).
- [ ] Leader election picks one writer; every replica builds its own tree, so a standby is warm.
- [ ] Consumers handle no events until the tree is ready after a start.
- [ ] `make check`, image build and startup and shutdown smoke tests pass.

Needs (2). Part of #805. Design: #806, "Restart, Readiness, and Replicas" and "Configuration".

---

## (4) Unified discovery: metrics exporter on the tree

Labels: enhancement, area/exporter

Serve today's exporter metrics from the tree, so the unified controller can replace today's exporter.

Done when:

- [ ] The metrics exporter consumer pulls each workload from the tree on its event and updates only the series that change; a scrape reads the stored series.
- [ ] A comparison test runs the same cluster state through today's exporter and the new consumer and gets the same metrics, apart from finished Pods, which have no Pod series by default.
- [ ] A Pod's `workload_uid` is its parent's when it has one, otherwise its root's.
- [ ] Open question 2 (metrics with several replicas) is decided and implemented.

Needs (3); Karta status and component metrics also need (6). Part of #805. Design: #806, "Workload Events and Consumers".

---

## (5) Unified discovery: grouping rules

Labels: enhancement, area/discovery

Link bare Pods to a parent workload by configured rules, so a Kueue pod group shows as one workload in every tool.

```yaml
grouping:
  - name: kueue-pod-group
    podSelector:
      matchExpressions: [ { key: kueue.x-k8s.io/pod-group-name, operator: Exists } ]
    parent:
      apiVersion: kueue.x-k8s.io/v1beta2
      kind: Workload
      nameFromLabel: kueue.x-k8s.io/pod-group-name
```

Done when:

- [ ] A rule links a Pod with no controller owner to a parent only when the parent lists the Pod's name and current UID in its owner references. Otherwise the child gets Grouped False with ParentMissing or ParentInvalid.
- [ ] The first linked child creates the parent's entry, with Karta on or off. The entry stays while the parent object exists and goes when it is deleted; the children stay, with the link cleared.
- [ ] Today's exporter Pod association setting maps to one rule, and its metrics keep the same workload identity.
- [ ] The first-version limits hold: one level, one parent per workload, a real parent object, and no component on children's Pods.
- [ ] Open question 6 (grouping limits) is decided.

Needs (2). Part of #805. Design: #806, "Grouping Workloads Under a Parent".

---

## (6) Unified discovery: Karta enricher

Labels: enhancement, area/discovery, area/catalog

Add Karta results to the tree for the consumers that need them, reusing today's exporter's Karta handling.

Done when:

- [ ] The enricher reads a workload's Pods from the tree and its root object from Karta's own watches, evaluates the definition, and writes the results back with the revision it evaluated.
- [ ] Its own writes do not trigger it again; the other consumers see them.
- [ ] Workloads Karta knows before they have Pods get an entry, and lose it when they are deleted and discovery has no Pods for them.
- [ ] Definitions come from the built-in catalog by default. Cluster Karta definitions are a setting; when on, a cluster definition overrides the catalog one. When off, the controller does not watch Karta objects and needs no access to them.
- [ ] The release that replaces today's exporter keeps cluster definitions on and logs a deprecation warning when the setting is only the default. A kli check lists the cluster's Karta objects and the workloads they match.
- [ ] With the CR exporter's Karta in the CR setting on, the Karta results reach the Workload CR: the definition and components on `spec.root`, `status.karta.phases`, each Pod's component, and the KartaEvaluated condition. If the CR exporter is not done yet, this check moves to it.
- [ ] Open question 4 (today's exporter's store) and open question 9 (cluster definitions when replacing today's exporter) are decided.

Needs (2). Part of #805. Design: #806, "Karta Enricher".

---

## (7) Unified discovery: Workload CRD

Labels: enhancement, area/discovery

Add the Workload CRD to this repo, so the CR exporter has an API to publish one CR per workload.

Done when:

- [ ] The CRD `workload.nvidia.com/v1alpha1` Workload is defined under the SDK API types and generated with `make lib-generate && make lib-manifests`.
- [ ] It has the core fields (`spec.root`, `status.pods`, the Ready condition, `status.lastReconcileTime`) and the optional Karta, parent and children fields, as in the design.
- [ ] `status.lastReconcileTime` is documented as the last write, not a liveness signal.
- [ ] Open question 8 (per-Pod `matching`) is decided, and the kind name clash with Kueue's Workload (open question 6) has a short name or a new kind.

Needs (D). Part of #805. Design: #806, "The Workload CR with Karta Enrichment".

---

## (8) Unified discovery: CR exporter

Labels: enhancement, area/discovery

Publish one Workload CR per workload from the tree, so platforms can read workloads from the Kubernetes API.

Done when:

- [ ] Off by default; when on, it covers every workload, GPU and CPU.
- [ ] Only the leader writes.
- [ ] It writes a CR only when the CR differs from the tree, with no per-CR heartbeat.
- [ ] After a start, it deletes nothing until the tree is rebuilt.
- [ ] It changes only CRs that carry its managed label.
- [ ] A workload with no Pods gets a CR only when it is a grouping parent or the Karta enricher is on.
- [ ] Karta in the CR is an optional setting, off by default. When the enricher runs, turning it on copies the Karta results into the CR; this issue does not wait for the enricher.

Needs (3) and (7). Part of #805. Design: #806, "Workload Events and Consumers".

---

## (9) Unified discovery: freshness signal

Labels: enhancement, area/discovery

Record in one place when the controller last confirmed the tree and the CRs are current, so readers can trust the CRs without a per-CR heartbeat.

Done when:

- [ ] The leader renews one small object with the time it last confirmed that discovery is ready, its watches are healthy, and the CRs match the tree.
- [ ] A stalled or stopped controller stops renewing.
- [ ] The object kind (Lease or ConfigMap), the renew period and the age at which readers stop trusting the CRs are decided (open question 5).
- [ ] The signal is kept apart from any saved copy of the tree.

Needs (3). Part of #805. Design: #806, open question 5.

---

## (10) Unified discovery: scale test at 30K Pods

Labels: enhancement, area/tests

Measure the unified controller at 30,000 Pods before it replaces today's exporter.

Done when:

- [ ] The scale test measures API load, memory, time to reflect a change, and drain and recovery after a restart, with the metrics exporter and the CR exporter on.
- [ ] A quiet cluster gets no per-CR writes, and API load does not grow with the Pod count.
- [ ] The results are recorded, including the rebuild time after a restart, to inform open question 3.

Needs (4) and (8). Part of #805. Design: #806, "Migration".

---

## (11) Unified discovery: kli and Headlamp on the shared library

Labels: enhancement, area/cli, area/headlamp

Move kli and Headlamp to the shared discovery library, so all tools agree on roots and grouping.

Done when:

- [ ] Without the controller, kli and Headlamp run the shared discovery once, on demand, and build the same tree.
- [ ] With the controller and the CR exporter on, they read the Workload CRs while the freshness signal is current, and run discovery themselves when it is missing or stale.
- [ ] A parent shows as one workload that expands to its children; from CRs, the children are listed by the parent-UID label.
- [ ] kli and Headlamp agree with the controller on roots and grouping for the design's examples.

Needs (1), (5) and (9). Part of #805. Design: #806, "kli and Headlamp".

---

## (12) Unified discovery: Helm chart

Labels: enhancement, area/helm

Ship the unified controller in the `karta` chart in place of today's exporter, so a cluster upgrades from one to the other without running both.

Done when:

- [ ] A `workloadDiscovery` values block, laid out like the controller's configuration, renders the Deployment (two replicas, leader election on), ConfigMap, ServiceAccount, Service and ServiceMonitor.
- [ ] The Service and ServiceMonitor keep today's exporter's name, port and labels, so existing scrape configs and dashboards keep working.
- [ ] The Workload CRD is in the chart's `crds/`, generated from its API types and never edited by hand.
- [ ] RBAC has one rule set per enabled part: the lease, Workload CRs and the freshness object with the CR exporter, and Karta objects only when cluster definitions are on. The default `workloadRules` stays list and watch on every resource, so owner kinds such as Nodes for static Pods are covered.
- [ ] `exporter` values still work for this release: the chart maps them to `workloadDiscovery`, renders only the unified controller, and prints a deprecation note. Setting both blocks, or a setting with no place in the unified controller, fails the render with a message naming it.
- [ ] `exporter.kartaDefinitionSource.cluster.enabled` keeps cluster definitions on by default, and the install notes point to the kli check.
- [ ] `helm-lint` and `helm-validate` pass, chart tests cover the value mapping, and Reference > Helm Chart Values and the install page are updated.
- [ ] Open question 10 (how long the chart keeps the `exporter` values) is decided.

Needs (4), (5) and (6). The CR exporter and freshness values join here, or in (8) and (9) if those merge later. Part of #805. Design: #806, "Helm Chart".
