<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Unified Workload Discovery: One Controller for Workload CRs and Metrics

This page is the high-level design for one controller that discovers workloads once and serves both the Workload CRD, one Workload CR per workload, and the metrics exporter. It covers the in-memory workload tree, discovery and grouping, the Karta enricher, the consumers, the Workload CR, the Helm chart, the migration, and the delivery plan, and leaves code-level changes to a follow-up implementation plan.

Read it before reviewing or building any part of the unified controller, and use the open questions at the end to see what is still undecided. The work is tracked in [issue #805](https://github.com/dsx-ai-factory/workload-map/issues/805). For how today's exporter discovers and evaluates workloads, refer to the [DSX workload exporter implementation design](../metrics-exporter/README.md).

## Problem

Three tools build the same thing today: a tree of workloads, rooted at each Pod's topmost owner, with the Pods attached. Each builds it in its own way, and only then does its own job.

| Tool | What it needs the workload tree for | How it builds the tree today |
| --- | --- | --- |
| kli `--all-types` | List every workload in the cluster, of any kind, with its Pods | On demand from the CLI, per run |
| Headlamp plugin | Show workloads and their Pods in the UI | In the browser, from what the UI lists |
| Metrics exporter | Export workload and Pod metrics, with Karta status and components | Its own in-cluster discovery and store |

The common part is the same in all three: map each Pod to its root owner and group the Pods under that root. What differs is what each tool does with the tree afterwards. Keeping three copies of the common part means three sets of edge cases (missing owners, owners created after their Pods, wrapper kinds, deletions), three performance profiles and three places to fix bugs.

Platforms also need workloads in the Kubernetes API, as one Workload CR per workload, so they can read and watch them without running discovery themselves. Built as its own controller, that would be a fourth copy of discovery, running beside the exporter, and the cluster would pay for two sets of watches, two caches and two discovery loops over the same Pods.

Below, "today's exporter" means the current workload exporter; "metrics exporter" means the new consumer that replaces it.

## Goals and Non-Goals

Goals:

- One in-cluster controller replaces the exporter's own discovery and publishes Workload CRs from the same discovery.
- One in-memory workload tree, built once from the Pods, shared by every consumer in the controller.
- One discovery logic, taken from the exporter, for mapping each Pod to its root owner.
- Consumers are pluggable and enabled by configuration: a CR exporter that keeps Workload CRs, and a metrics exporter.
- A Karta enricher adds Karta results to the tree for the consumers that need them.
- Readers get one Workload CR per workload wherever the CR exporter is on. Finished Pods are left out of status.pods by default, and status.lastReconcileTime moves only when the CR is written, so it is not a liveness signal (refer to open question 5). The Karta fields are optional.
- Handle 30K Pods per cluster with flat API load: owners read from watched caches, no periodic API calls per workload.

Non-goals:

- Changing what Karta matches or how Karta definitions are written.
- Changing the metrics the exporter publishes when the unified controller replaces it. A later release turns finished Pods off by default, and their Pod series go with them (refer to Migration).
- New kinds of consumers beyond the CR exporter and the metrics exporter, in this design.
- Code-level changes; a follow-up implementation plan covers them.

## Overview

One controller builds one in-memory workload tree from the Pods, and every tool-specific behaviour runs as a consumer of that tree's events.

![Unified controller: discovery, tree, three consumers](overview.png)

Discovery is the only part that watches Pods and climbs owners. Consumers are enabled by configuration; each pulls the workload it was told about from the tree. The Karta enricher is the one consumer that writes back: its Karta results, and the workloads Karta knows before they have Pods.

The whole controller at work, with the CR exporter, the metrics exporter and the Karta enricher all enabled, following one workload from creation to deletion:

![The unified controller end to end](workload-controller.gif)

## What Changes for Users

This section sets the behavior a user can rely on. The exact Helm values and their examples are an API, and are agreed in the implementation issues before the controller's configuration is written.

| User | Today | With the unified controller |
| --- | --- | --- |
| Reads the exporter's metrics | Scrapes today's exporter | The same metrics from the same Service name, port, and labels. They stay the same until the release that removes today's exporter, which turns finished Pods and cluster Karta definitions off by default; a setting keeps each of them on |
| Installs the exporter with the `karta` chart | Sets the `exporter` values | Moves to the `workloadDiscovery` values in the three stages below |
| Wants workloads in the Kubernetes API | Has no Workload CRs | Can turn on the CR exporter, a separate output that is off by default and does not depend on the metrics |
| Uses kli or Headlamp | Each tool discovers workloads by itself | The same roots and grouping as the controller, when the tool can read the controller's configuration; otherwise it says that results can differ |

An exporter user moves in three stages (refer to Helm Chart):

1. Opt-in. Nothing changes by default. A user can switch to the unified controller early, and switch back.
2. Switch. A chart upgrade with the same `exporter` values runs the unified controller. The user then moves the values to `workloadDiscovery`.
3. Removal. The `exporter` values no longer work, so they must be moved before this upgrade.

Edge cases a user can meet:

- `exporter` is still enabled at the removal release: the render fails with a message, so the metrics do not disappear silently (refer to Helm Chart).
- Both `exporter` and `workloadDiscovery` are enabled: the render fails (refer to Helm Chart).
- The installer restricts what the controller can list: the controller still becomes ready, and only the Pods whose owners it cannot list stay unresolved (refer to Helm Chart).
- The controller restarts: it writes and deletes no CRs until the tree is rebuilt (refer to Restart, Readiness, and Replicas).
- A workload is too large for one CR: the CR is still written with exact Pod counts, its Pod list is cut, and a condition says so (refer to Workload Events and Consumers).

## The In-Memory Workload Tree

The controller keeps one in-memory entry per workload, shaped like the Workload CR. Using the CR's shape means the CR exporter can copy an entry to a CR without translating it, and readers already know the model.

Each entry holds:

- the root owner: its kind, name and identity;
- the owner chain from the root down to the Pods;
- the Pods that belong to the workload, with the fields consumers need (phase, node, device use). Finished Pods (Failed, Succeeded) are left out by default; a shared setting keeps them until they are deleted. The release that replaces today's exporter turns that setting on;
- Karta results, when the Karta enricher is on: the matched definition and what it adds to the tree.

An entry is created from three sources:

- discovery, when a Pod maps to a root that has no entry yet;
- grouping, part of discovery, when a grouping rule links a workload to a parent that has no entry yet. The parent's entry has no Pods of its own. With the Karta enricher off, it exists while it has at least one linked child;
- the Karta enricher, when Karta knows a workload that has no Pods yet, for example a suspended or pending job.

All sources key the entry by the same root, so a workload that Karta found first and whose Pods appear later stays one entry.

An entry stays while it has a Pod, a linked child, or a claim from the Karta enricher. When the last of these goes, the entry goes, even if the root object still exists. The tree after a restart is therefore the same as before it, because each of the three can be read again from the cluster (refer to open question 1).

Two parts write to the tree: discovery writes the owner chain, the Pods, the parent links and the grouping parents, and the Karta enricher writes Karta results and the workloads Karta knows without Pods. Consumers only read it. The tree is rebuilt from the cluster on every start. Whether to also save it for a quicker recovery is an open question.

### Tree API

The tree exposes one read side for every consumer and one write side per writer. Each part sees only the operations its role allows, so the rules above (consumers only read; the enricher never changes owners or Pods) hold by construction, not by convention.

Identity and the entry, shaped like the Workload CR:

```go
package tree

import (
	"context"
	"errors"
	"iter"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
)

// Key identifies a workload by its root object's UID. UIDs are unique cluster-wide
// and survive renames, so a deleted and recreated root with the same name is a new workload.
type Key struct {
	UID types.UID
}

// ObjectRef names one object in an owner chain or a parent link.
type ObjectRef struct {
	GVK       schema.GroupVersionKind
	Namespace string
	Name      string
	UID       types.UID
}

// Workload is an immutable snapshot. Writers replace entries; readers never mutate them.
type Workload struct {
	Key      Key
	Root     ObjectRef
	Owners   []OwnerNode       // merged owner tree, from the root down to the Pods
	Pods     []Pod             // finished Pods only when configured
	Karta    *KartaResult      // nil when the enricher is off or has not evaluated the workload yet
	Parent   *ParentLink       // set on a grouped child, only when the parent is valid
	Grouped  *metav1.Condition // RuleMatched, ParentMissing, or ParentInvalid; nil when no rule selects the workload
	Children ChildrenInfo      // set on a parent: count and rule, not the list
	Sources  SourceSet         // who created or keeps the entry: Discovery, Grouping, Karta
	Revision uint64            // bumped on every change; lets a consumer skip work it already did
}

type OwnerNode struct {
	Ref      ObjectRef
	Children []types.UID // owner or Pod UIDs directly below this node
}

type Pod struct {
	Ref       ObjectRef
	Phase     corev1.PodPhase
	NodeName  string
	Devices   DeviceUse       // what the metrics exporter needs
	Component *KartaComponent // set by the enricher
}

type KartaResult struct {
	Definition DefinitionRef // source (Catalog or Cluster) and name; empty when no definition matched
	Components []Component
	Links      []ObjectRef
	Phases     []string
	Evaluated  metav1.Condition // KartaEvaluated: Matched or NoDefinition
}

type ParentLink struct {
	Parent ObjectRef
	Rule   string
}

type ChildrenInfo struct {
	Count int
	Rule  string
}
```

Read side, for every consumer:

```go
// Reader is what consumers get. All reads return snapshots and never block on writers.
type Reader interface {
	// Get returns the current entry. ok is false when the workload is gone:
	// that is how a consumer learns about a delete from a key-only event.
	Get(key Key) (w *Workload, ok bool)

	// All yields every workload in a namespace, or in all namespaces for "".
	// Each entry is a consistent snapshot; the walk as a whole is not a
	// point-in-time view. Breaking out of the range loop stops the walk.
	All(namespace string) iter.Seq[*Workload]

	// WorkloadForPod maps a Pod to the workload it is in, for metrics and kli lookups.
	WorkloadForPod(podUID types.UID) (Key, bool)

	// Children lists a parent's children from an in-memory index.
	// The CR stores only the child's link; the tree keeps both directions.
	Children(parent Key) []Key

	// Ready is true once discovery has rebuilt the tree after a start.
	// The CR exporter must not delete anything before then.
	Ready() bool
	WaitReady(ctx context.Context) error
}
```

Events:

```go
// Source says which writer made a change, so a writer can ignore its own changes.
type Source int

const (
	SourceDiscovery Source = iota
	SourceKarta
	SourceGrouping
)

// Subscriber is a consumer's event feed. Events carry only the key; repeated events
// for the same key collapse into one, and the consumer pulls the latest entry.
type Subscriber interface {
	Next(ctx context.Context) (Key, error) // blocks until a key is ready
	Done(key Key)                          // marks the key handled
	Retry(key Key)                         // requeues with backoff
}

type SubscribeOptions struct {
	Name          string   // for metrics and logs
	IgnoreSources []Source // the Karta enricher ignores SourceKarta, so it cannot loop
}

type Notifier interface {
	Subscribe(ctx context.Context, opts SubscribeOptions) Subscriber
}
```

Write side, one interface per writer:

```go
// DiscoveryWriter is used only by discovery. It owns the owner chain, the Pods
// and the parent links.
type DiscoveryWriter interface {
	// UpsertPod places a Pod under its root, merging its owner chain into the tree.
	// Moving a Pod to another root removes it from the old one in the same call.
	// Every call bumps the revision, even when no stored field changed: discovery also
	// calls it when the labels, annotations, or owner references of a Pod change.
	UpsertPod(ctx context.Context, root ObjectRef, chain []ObjectRef, pod Pod) error

	// RemovePod removes a Pod from its workload. Removing the last Pod drops the
	// entry, unless it has linked children or Karta still knows it.
	RemovePod(ctx context.Context, podUID types.UID) error

	// RemoveRoot drops the entry when its root is deleted, unless Karta still
	// knows it; then only the discovery part goes. A grouping parent's entry
	// goes the same way when the parent object is deleted; its children stay,
	// with the link cleared.
	RemoveRoot(ctx context.Context, root Key) error

	// SetParent records the outcome of the grouping rules for a child.
	// A non-nil link is always a valid parent: linking creates the parent's entry
	// if it has none, with source Grouping. A nil link unlinks the child, and
	// unlinking the last child drops the parent's entry unless Karta still knows it.
	// grouped is stored on the child on its own, so a missing or invalid parent is
	// reported with a nil link and creates no entry. It is nil when no rule selects the child.
	SetParent(ctx context.Context, child Key, link *ParentLink, grouped *metav1.Condition) error

	// MarkSynced is called once after the initial rebuild; it flips Ready.
	MarkSynced()
}

// ErrStaleRevision rejects a Karta result computed from an entry revision that is no longer current.
var ErrStaleRevision = errors.New("tree: entry changed since the result was evaluated")

// KartaWriter is used only by the Karta enricher. It never touches owners or Pods.
type KartaWriter interface {
	// SetResult writes or clears (nil) the Karta results of an existing entry.
	// evaluated is the entry revision the result was computed from. If the entry has
	// changed since, the write is rejected with ErrStaleRevision and the enricher
	// evaluates the entry again.
	SetResult(ctx context.Context, key Key, evaluated uint64, r *KartaResult, podComponents map[types.UID]KartaComponent) error

	// EnsureWorkload creates an entry for a workload Karta knows before it has Pods.
	EnsureWorkload(ctx context.Context, root ObjectRef) error

	// ForgetWorkload removes Karta's claim; the entry goes only if
	// discovery has no Pods or linked children for it.
	ForgetWorkload(ctx context.Context, key Key) error
}
```

Construction:

```go
type Options struct {
	KeepFinishedPods bool
}

// Tree is the whole store; main wires each part to the component that may use it.
type Tree interface {
	Reader
	Notifier
	Discovery() DiscoveryWriter
	Karta() KartaWriter
}

func New(opts Options) Tree
```

Every entry is a snapshot that writers replace and readers never change, so readers need no locks. Each entry carries a revision that grows on every change, so a consumer can skip a workload it has already handled at that revision. Saving the tree (open question 3) and the freshness signal (open question 5) belong to the controller around the tree, not to this API.

### Example: A LeaderWorkerSet in the Tree

A LeaderWorkerSet vllm with two groups (replicas: 2), each with one leader and two workers (size: 3), matched by the catalog definition leaderworkerset-x-k8s-io-leaderworkerset-v1. The LeaderWorkerSet controller builds this owner chain; a leader Pod owns its group's worker StatefulSet:

```text
LeaderWorkerSet vllm
`-- StatefulSet vllm                 (leaders)
    |-- Pod vllm-0                   leader, group 0
    |   `-- StatefulSet vllm-0       (workers of group 0, owned by the leader Pod)
    |       |-- Pod vllm-0-1
    |       `-- Pod vllm-0-2
    `-- Pod vllm-1                   leader, group 1
        `-- StatefulSet vllm-1
            |-- Pod vllm-1-1
            `-- Pod vllm-1-2
```

The same workload as one tree entry (UIDs shortened):

```go
var vllm = &Workload{
	Key:  Key{UID: "l1"},
	Root: ref(lwsGVK, "serve", "vllm", "l1"),

	// The merged owner tree. Leader Pods appear twice: as owners here,
	// and as Pods below. A Pod can be an owner in this tree.
	Owners: []OwnerNode{
		{Ref: ref(lwsGVK, "serve", "vllm", "l1"), Children: []types.UID{"s0"}},
		{Ref: ref(stsGVK, "serve", "vllm", "s0"), Children: []types.UID{"p0", "p1"}},
		{Ref: ref(podGVK, "serve", "vllm-0", "p0"), Children: []types.UID{"s1"}},
		{Ref: ref(podGVK, "serve", "vllm-1", "p1"), Children: []types.UID{"s2"}},
		{Ref: ref(stsGVK, "serve", "vllm-0", "s1"), Children: []types.UID{"w01", "w02"}},
		{Ref: ref(stsGVK, "serve", "vllm-1", "s2"), Children: []types.UID{"w11", "w12"}},
	},

	// Every Pod of the workload, leaders included. Component and instance come from Karta:
	// the group instance from the group-index label, leader or worker from the definition's selectors.
	Pods: []Pod{
		{Ref: ref(podGVK, "serve", "vllm-0", "p0"), Phase: corev1.PodRunning, NodeName: "gpu-node-1", Component: &KartaComponent{Name: "leader", Instance: "0"}},
		{Ref: ref(podGVK, "serve", "vllm-0-1", "w01"), Phase: corev1.PodRunning, NodeName: "gpu-node-1", Component: &KartaComponent{Name: "worker", Instance: "0"}},
		{Ref: ref(podGVK, "serve", "vllm-0-2", "w02"), Phase: corev1.PodRunning, NodeName: "gpu-node-2", Component: &KartaComponent{Name: "worker", Instance: "0"}},
		{Ref: ref(podGVK, "serve", "vllm-1", "p1"), Phase: corev1.PodRunning, NodeName: "gpu-node-3", Component: &KartaComponent{Name: "leader", Instance: "1"}},
		{Ref: ref(podGVK, "serve", "vllm-1-1", "w11"), Phase: corev1.PodRunning, NodeName: "gpu-node-3", Component: &KartaComponent{Name: "worker", Instance: "1"}},
		{Ref: ref(podGVK, "serve", "vllm-1-2", "w12"), Phase: corev1.PodPending, NodeName: "", Component: &KartaComponent{Name: "worker", Instance: "1"}},
	},

	Karta: &KartaResult{
		Definition: DefinitionRef{Source: "Catalog", Name: "leaderworkerset-x-k8s-io-leaderworkerset-v1"},
		Components: []Component{
			{Name: "group", Instances: []Instance{{Key: "0", Replicas: 3}, {Key: "1", Replicas: 3}}},
			{Name: "leader", Instances: []Instance{{Key: "0", Replicas: 1}, {Key: "1", Replicas: 1}}},
			{Name: "worker", Instances: []Instance{{Key: "0", Replicas: 2}, {Key: "1", Replicas: 2}}},
		},
		Phases:    []string{"Initializing"}, // the LeaderWorkerSet reports Progressing True while vllm-1-2 is Pending
		Evaluated: metav1.Condition{Type: "KartaEvaluated", Status: metav1.ConditionTrue, Reason: "Matched"},
	},
	Sources:  SourceSet{Discovery: true, Karta: true},
	Revision: 12,
}
```

What the example shows:

- A Pod can be an owner. Worker Pods climb Pod, StatefulSet vllm-0, leader Pod vllm-0, StatefulSet vllm, LeaderWorkerSet. Discovery must accept a Pod as an intermediate owner; the Pod watch already holds it, so this costs no extra watch or API call. The leader Pod is also in Pods.
- No grouping rule is needed. The owner chain alone reaches the LeaderWorkerSet, so it is one entry and one CR with all six Pods.
- Instances come from Karta, not from the tree. The tree has two worker StatefulSets; "group 0" and "group 1" come from the definition: the group-index label gives the instance, worker-index "0" marks the leader, and the leader-name annotation marks workers.
- A leader restart keeps the entry. Deleting leader Pod vllm-0 makes Kubernetes delete its worker StatefulSet and Pods, and the LeaderWorkerSet recreates the group. The root is unchanged, so only the entry's Pods and owner nodes change, and the events collapse to a few updates for vllm.
- Phases come from the LeaderWorkerSet's status, not from the Pods. While vllm-1-2 is Pending, the LeaderWorkerSet reports Progressing True, which the definition maps to Initializing. Once every group is ready, it reports Available True, which maps to Running.

The example fills in two shapes the API above leaves open: KartaComponent has an instance, and Component lists its instances with their replicas, matching the CR's instances list.

## Discovery: From Each Pod to Its Root Workload

Discovery uses today's exporter's logic to map each Pod to its root owner, then adds the Pod to that root's workload. A separate discovery evaluation chose the exporter's logic over a design built around the Workload CR, with the CRs as its state, on matching correctness and API cost (refer to Alternatives considered).

How the tree is built, step by step:

![Building the in-memory workload tree](workload-build.gif)

How it works, at a high level:

1. Watch Pods in the selected namespaces.
2. For each Pod, follow its controlling owner up to the topmost owner. Configured wrapper kinds are skipped, so a wrapper never becomes the root.
3. Read owners from watched caches, never by calling the API per Pod. Owner kinds are watched with metadata only, started the first time a kind is seen.
4. Add the Pod and its owner chain to the root's workload entry. Merging the chains of all Pods gives the owner tree.
5. Keep the tree current on Pod and owner changes: new Pods, deleted Pods, owners deleted or re-parented, and owners created after their Pods (the Pod waits for its owner instead of becoming a root).

Three things are added to the exporter's logic for this design:

- keeping the merged owner tree, not only the root and the Pods;
- reacting only to the Pod changes that matter to the tree: changes that can move a Pod to another workload, and changes to the Pod fields the tree stores (phase, node, device use), and changes to the Pod's labels, annotations, and owner references, which Karta reads and the tree does not store;
- finding a changed owner's descendants directly, instead of rescanning the namespace.

One function decides which owner the climb follows. The climb, the change filter, the descendant lookup, and the Karta enricher's check that an object is a root all use it, so a later change to the rule (open question 11) applies everywhere at once.

With finished Pods off, a Pod that moves to Failed or Succeeded leaves its workload, and the workload gets an event. A bare Pod is its own root, so its workload is removed when it finishes; if it was grouped, its parent's child count drops.

### Grouping Workloads Under a Parent

How grouping works, step by step, for a Kueue pod group:

![Grouping workloads under a parent](workload-grouping.gif)

Some platforms create bare Pods and a separate object that stands for the whole workload. Kueue's pod groups are one example: each Pod carries a group label, and Kueue creates one of its Workload objects for the group, with an owner reference back to each Pod. Today's exporter handles this case with its Pod association setting, but only for its metrics.

The design makes it a generic step after discovery:

- Discovery maps each Pod to its owner-chain root, as above. A bare Pod is its own workload.
- Configured grouping rules then link such workloads to a parent workload. A rule selects Pods by label, names the parent's kind, and reads the parent's name from a Pod label. The parent must list the Pod's name and current UID in its owner references, as today's association requires.
- The child records its parent. The tree keeps both directions in memory; the CR stores only the child's link.
- The parent's owner references point at its Pods, so its owner chain ends at a Pod. The rule overrides that: the parent is a root of its own, not a child of one of its Pods.

Limits for the first version (open question 6):

- One level: a parent has no parent.
- At most one parent per workload, and no cycles.
- The parent is a real object with a UID.
- A rule applies only to Pods with no controller owner. A Pod owned by a Job or another controller keeps its root.
- A parent's Karta definition sets no component on its children's Pods. A child's own definition still does. For the parent, the enricher writes only the parent's entry, so the revision check on that one entry covers the result. Today's catalog needs nothing more: the Kueue definition has only a root component. If a definition later gives children's Pods a component, the tree can bump a parent's revision whenever a child changes and keep those components on the parent's entry, so the single-entry write and its revision check still hold.

Lifecycle follows the owner rules:

- A parent created after its children: the children wait, with Grouped False and reason ParentMissing, as discovery waits for an owner created after its Pod. With Kueue this is the normal path, since Kueue creates its Workload after it sees the Pods.
- A parent with no owner reference back to the Pod: Grouped False with reason ParentInvalid, and the Pod stays its own workload.
- The first linked child creates the parent's entry, with Karta on or off. The parent object is read from discovery's watch on the rule's parent kind, which is also how discovery checks its owner references.
- A parent whose children are all gone loses its entry when the Karta enricher is off, as open question 1 proposes for workloads whose Pods all went away. A new linked child creates it again. When the enricher is on and a definition covers the parent's kind, the entry stays while the parent object exists.
- A deleted parent: its entry goes, unless Karta still knows it. The children stay, with the link cleared and Grouped False with reason ParentMissing.
- A child that stops matching the rule, for example after a label change, is unlinked.

Grouping rules live in the shared discovery library, so kli, Headlamp, and the controller group Pods alike when they use the same rules, not only find the same roots. For where the rules come from, refer to kli and Headlamp.

## Karta Enricher

The Karta enricher adds Karta results to each workload in the tree. The metrics exporter needs it; the CR exporter can use it too. It reuses today's exporter's Karta handling, so the Karta evaluation keeps its behaviour. Whether it keeps today's exporter's store as a private cache, or the tree replaces it, is an open question.

- Input: a workload changed in the tree; a workload of a kind Karta covers was created or deleted in the cluster; a Karta definition in the cluster was added, changed or removed (only when cluster definitions are enabled).
- Work: match the workload's root against the Karta definitions (the built-in catalog, plus Karta definitions in the cluster when enabled; off by default), then evaluate status and components for the workload and its Pods.
- Output: the Karta results written into that workload's entry in the tree. The enricher never changes the owner chain or the Pods.

What the enricher reads, and from where:

| Enricher job | What it needs | Where it comes from |
| --- | --- | --- |
| Workload status and phases | The root object and its status | Karta's own watches on the kinds it covers, not the tree |
| Pod-level results: which component each Pod belongs to | The workload's Pods, and when that set or a Pod's metadata changes | The tree: discovery has already mapped each Pod to its root |
| Pod-level results: the component and instance of one Pod | The Pod object: its labels, annotations, and owner references | Discovery's Pod cache, with no API call |

The enricher reads only the workload's Pod membership from the tree; it does not use the owner chain. Reading it from the tree avoids a second Pod watch and a second owner climb, which would be a copy of discovery. Tree events are also the right trigger for Pod-level results: a Pod that joins, finishes, moves, or is relabelled can change the component mapping even when the root object has not changed.

The Pod objects come from the cache behind discovery's Pod watch, so the tree does not copy their metadata. The two cannot leave a stale result. The enricher reads the entry first and the Pods after it, and the cache holds a change before discovery handles it, so the Pods are at least as new as the entry. If a Pod changes after the enricher reads it, discovery bumps the entry's revision, and the workload is evaluated again. A Pod that is in the entry but no longer in the cache was deleted: the enricher skips it, and the entry changes when discovery handles the delete.

Karta can know a workload before it has Pods, for example a suspended or pending job. So the enricher also notifies the tree about workloads, not only about results:

| Karta sees | The tree does |
| --- | --- |
| A workload of a covered kind is found | Creates its entry if missing, with no Pods yet |
| That workload is deleted | Removes its entry, unless discovery still maps Pods or links children to it |
| A cluster Karta definition is added (when enabled) | Creates entries for the existing workloads that definition now covers, and enriches them |
| A cluster Karta definition is removed (when enabled) | Removes the Karta results; removes entries that have no Pods and no linked children |

A change that the enricher itself made does not trigger the enricher again, so enrichment cannot loop. It does trigger the other consumers, so they see the Karta results and the Pod-less workloads.

When no consumer needs Karta, the enricher is off and costs nothing.

Where definitions come from: by default, only the built-in catalog. Karta objects in the cluster are off by default; when enabled, they are read too, and a cluster definition overrides the catalog one for the same kind. With them off, the controller does not watch Karta objects, needs no access to them, and the Karta CRD does not have to be installed. The set of definitions then changes only when the controller is upgraded, so the definition rows of the table above apply only when cluster definitions are enabled.

The enrichment process, step by step:

![Karta enrichment](workload-karta.gif)

### Building the Tree: Separated or Combined

The sections above describe a separated build: discovery and the Karta enricher are two writers to one tree. A combined build is the other option. Both are on the table (open question 7).

Option A, separated. Discovery builds the tree from Pods and their owners. The Karta enricher reads root objects through its own watches, evaluates Karta, and writes results and Pod-less workloads back.

Option B, combined. One builder takes both inputs: the owner chain places Pods, and Karta definitions say what each workload is. Each entry is written once, with both parts.

|  | A: separated | B: combined |
| --- | --- | --- |
| Reuse | Today's exporter discovery and Karta handling, almost unchanged | Mostly new code; less of the evaluated exporter logic is kept |
| Writers per entry | Two. A new Pod gives two events (placed, then enriched), and the entry briefly has the Pod without its component | One. Each entry changes in one step; fewer events |
| Workloads without Pods | The enricher notifies the tree (the table above) | Natural: a covered object with no Pods is an entry |
| Karta off | Discovery works unchanged; the enricher does not run | Needs a Pods-only path, which is option A inside B |
| Pod placement | Owner chain and grouping rules only; a bad definition cannot misplace Pods | Definitions can also say which Pods belong to a workload, which could replace separate grouping rules; a definition change can move Pods |
| Hot path | Karta evaluation runs after placement, off the Pod path | Karta evaluation runs on every Pod change that touches a covered workload |
| Watches | Two sets on the same kinds unless shared (discovery metadata-only, Karta full objects) | One set, shared by design |
| Shared library for kli and Headlamp | Discovery does not depend on Karta | Discovery depends on Karta (both tools already use Karta) |
| Testing | Each part on its own | Together |

Example: one new Pod in each option. PyTorchJob llama (catalog definition kubeflow-org-pytorchjob-v1) is running with two workers. Its entry is at revision 10, with Pods llama-master-0 (component master) and llama-worker-0 (component worker). Pod llama-worker-1 is created.

Option A, separated:

```text
1. Discovery    UpsertPod(root llama, chain [PyTorchJob llama], Pod llama-worker-1)
                rev 11  Pods: llama-master-0 (master), llama-worker-0 (worker), llama-worker-1 (none)
                event -> CR exporter, metrics exporter, Karta enricher
2. Consumers    may read rev 11: llama-worker-1 is in the workload, with no component yet
3. Enricher     reads the Pods at rev 11 from the tree and PyTorchJob llama from its watch,
                evaluates the definition, SetResult(llama, 11, ...)
                rev 12  llama-worker-1 (worker)
                event -> CR exporter, metrics exporter (the enricher ignores its own change)
4. Consumers    read rev 12 and write the component
```

If the consumers have not handled rev 11 when rev 12 lands, the two events collapse and they write once. The revision guard covers a race between the writers. Suppose llama-worker-0 fails while the enricher evaluates rev 11, and discovery removes it at rev 12. The enricher's result for rev 11 is then dropped, and it evaluates again at rev 12, writing rev 13.

Option B, combined:

```text
1. Builder      places llama-worker-1 under PyTorchJob llama by its owner chain,
                evaluates the definition over the new Pod set, writes once
                rev 11  Pods: llama-master-0 (master), llama-worker-0 (worker), llama-worker-1 (worker)
                event -> CR exporter, metrics exporter
2. Consumers    read rev 11 and write once
```

There is one writer, so no state without a component and no race between writers. The cost is on the Pod path. The Pod is placed only after the definition is evaluated, so a slow evaluation delays placement of every Pod in a covered workload. A Pod whose root no definition covers skips evaluation. A bare Pod does not, because the built-in core-pod-v1 definition covers it.

The table below follows a longer sequence and counts the events each option gives.

Example: the combined build for a PyTorchJob llama (catalog definition kubeflow-org-pytorchjob-v1) and a Kueue pod group train-a, with the events each option gives:

| Step | Input | Combined builder writes | Events, B | Events, A |
| --- | --- | --- | --- | --- |
| 1 | PyTorchJob llama is created, suspended | Sees a covered kind on the shared watch, evaluates the definition, creates the entry: root llama, definition, phases \[Suspended\], no Pods | 1 | 1-2 (enricher creates the entry, then writes results) |
| 2 | Pod llama-master-0 is created | Places the Pod by its owner chain and evaluates its component in the same step: Pod llama-master-0, component master | 1 | 2 (discovery places the Pod, then the enricher adds the component) |
| 3 | The job resumes; Pods run | Re-evaluates once for the batch of changes: phases \[Running\] | 1 per collapsed batch | 1 per collapsed batch from each writer |
| 4 | Bare Pods train-a-head and train-a-worker, labelled with the pod group, and Kueue Workload train-a | If the Kueue definition said which Pods belong to it, the Pods would go straight into train-a's entry. Today's definition has only a root component, so this needs a new definition field. No child entries and no grouping rule | 1 per change | 1 per Pod as its own workload, then grouping links them, then the enricher |
| 5 | The Kueue definition is removed (a cluster definition, with cluster definitions enabled; or a catalog change in an upgrade) | train-a loses its Karta results, and its Pods lose the membership that came from the definition: each moves back to its own workload | 3 (train-a and two Pods) | 1 (only the Karta results change; grouping rules are separate) |

Step 4 is B's strongest case: once definitions can describe membership, the workload is one entry, and the CR is one CR with both Pods in status.pods, not a parent and two children. Step 5 is its main risk: a definition change moves Pods between workloads, which every consumer sees as workloads appearing and disappearing.

Proposed: option A, with three changes that take most of B's benefits:

- Shared watches: discovery and the enricher read from one set of watches per kind, full objects for kinds Karta covers and metadata only for the rest.
- Revision guard: the enricher writes with the entry revision it evaluated. A result for an older revision is dropped and evaluated again, which closes the gap between the two writers.
- Membership from definitions, later: a Karta definition can optionally provide a grouping rule, so definitions help place Pods without Karta evaluation moving into discovery.

If one writer still proves worth it after measuring at 30K Pods, B can follow from there.

## Workload Events and Consumers

When a workload entry changes, the tree sends an event naming that workload to every enabled consumer. Events carry only the workload's identity; each consumer pulls the current entry from the tree when it handles the event. Repeated events for the same workload collapse into one, so a busy workload does not flood a consumer, and a consumer always acts on the latest state.

| Consumer | On each event | Writes to |
| --- | --- | --- |
| CR exporter | Pulls the workload from the tree, compares it with its Workload CR, and creates, updates or deletes the CR only when they differ | Workload CRs in the cluster |
| Metrics exporter | Pulls the workload from the tree and checks whether its workload or Pod metrics need to change | Its metric series, read at scrape time |
| Karta enricher | Reads the workload's Pods from the tree and its root object from Karta's watches, evaluates Karta, writes the results back. Also runs on cluster and definition changes, not only tree events | The tree: Karta results, and entries for workloads Karta knows before they have Pods |

CR exporter rules:

- Disabled by default. When enabled, it covers every workload, GPU and CPU alike.
- Karta in the CR is configurable: when it is enabled for the CR exporter, the Karta results are added to the Workload CR.
- Only one controller replica writes CRs, chosen by leader election.
- No per-CR heartbeat. It writes a CR only when the CR differs from the tree, so a quiet cluster makes no per-workload writes. Readers learn that the CRs are current from one controller-level freshness signal instead (refer to open question 5).
- It does not start deleting CRs until discovery has rebuilt the tree after a start; otherwise a restart would delete every CR.
- It changes only the CRs it manages, marked with its own label. It never deletes a CR without that label, even when the workload is missing from the tree.
- Every entry in the tree gets a CR, and a workload with no entry has none. A workload with no Pods has an entry only when it is a grouping parent with a linked child, or when the Karta enricher is on and a definition covers its kind (refer to open question 1).
- A workload too large for one CR still gets one: the Pod list is cut at a limit, the Pod counts stay exact, and a condition says that the list was cut. The limit and the condition are settled with the Workload CRD.

How the CR exporter handles events, step by step:

![CR exporter handling workload events](workload-cr.gif)

Metrics exporter rules:

- It keeps the metrics it publishes today and reads them from the tree instead of from its own discovery.
- It needs the Karta enricher for Karta status and component metrics.
- A Pod's workload identity (workload\_uid) is its parent's when it has one, otherwise its root's. This keeps today's Pod association output.

How the metrics exporter handles events, step by step:

![Metrics exporter handling workload events](workload-metrics.gif)

## The Workload CR with Karta Enrichment

The Workload CR holds one workload: its owner tree, its Pods and its conditions, with optional Karta fields, and optional parent and child fields for grouping. When "Karta in the CR" is off, the CR exporter writes none of the Karta fields. When it is on, the CR exporter copies the enricher's results from the tree into these fields. The API is `workload.nvidia.com/v1alpha1`, and every Karta and grouping field is optional.

| Part of the CR | Field type | What it holds |
| --- | --- | --- |
| `metadata.name`, `spec.root` | Core | One CR per topmost owner; the owner tree from the root down to the Pods |
| spec.parent | Optional | On a child: set by discovery from a grouping rule; the parent's kind, name and UID, and the rule that linked them. A parent-UID label on the CR lets readers list a parent's children |
| `karta` on `spec.root` | Optional | Set when a Karta definition matches the root: the definition (source and name), its components (component, instances, replicas), and links to other workloads when the definition has references |
| `status.pods` | Core, with an optional `karta` per Pod | The Pods; per Pod, the Karta component and instance it belongs to. Finished Pods are left out by default |
| status.pods\[\].matching | Open | The per-Pod device filter result; whether it stays is open question 8 |
| `status.karta.phases` | Optional | The phases Karta returns for the workload, as a list (a workload can be Running and Degraded at once) |
| `KartaEvaluated` condition | Optional | True with reason Matched; False with reason NoDefinition when no definition covers the workload |
| `Ready` condition | Core | Reasons include Reconciled, and NoPods for a workload with no Pods |
| status.children | Optional | On a parent: the number of children and the rule. A count, not the list, so a child added or removed does not rewrite a large parent CR |
| Grouped condition | Optional | On a workload that a grouping rule selects: True with reason RuleMatched; False with reason ParentMissing or ParentInvalid, and then the CR has no spec.parent |
| status.lastReconcileTime | Core | Set when the CR exporter writes the CR, not on a timer, so it is not a liveness signal; readers use the controller's freshness signal (open question 5) |

Why the split: the matched definition and the component structure describe what the workload is, so they sit on the root node in `spec`. Phases change often, so they sit in `status`, where updates do not bump `metadata.generation`.

Karta matches only the workload's root. Discovery already skips wrapper kinds, so each CR has at most one match, and the phases need no key to say which node they belong to. Matching nodes below the root would need a list keyed by node and is not part of this design.

A running PyTorchJob, with Karta in the CR on:

```yaml
apiVersion: workload.nvidia.com/v1alpha1
kind: Workload
metadata:
  name: ml-kubeflow.org-v1-pytorchjob-llama       # topmost owner
  namespace: ml
spec:
  root:                                           # the owner tree
    group: kubeflow.org
    version: v1
    kind: PyTorchJob
    name: llama
    uid: a1a1...
    karta:                                        # on the root, which Karta matched
      definition: { source: Catalog, name: kubeflow-org-pytorchjob-v1 }
      components:
        - name: master
          kind: { version: v1, kind: Pod }
          instances: [ { replicas: 1 } ]
        - name: worker
          kind: { version: v1, kind: Pod }
          instances: [ { replicas: 2 } ]
    resources:
      - { version: v1, kind: Pod, name: llama-master-0, uid: ... }
      - { version: v1, kind: Pod, name: llama-worker-0, uid: ... }
      - { version: v1, kind: Pod, name: llama-worker-1, uid: ... }
status:
  pods:
    - name: llama-master-0
      phase: Running
      karta: { component: master }                # optional
    - name: llama-worker-0
      phase: Running
      karta: { component: worker }
    - name: llama-worker-1
      phase: Running
      karta: { component: worker }
  karta:
    phases: [Running]                             # optional
  conditions:
    - { type: Ready, status: "True", reason: Reconciled }
    - { type: KartaEvaluated, status: "True", reason: Matched }
```

The same job while suspended, before it has Pods. The Karta enricher created its entry, so it has a CR with no Pods:

```yaml
spec:
  root:
    kind: PyTorchJob
    name: llama
    karta:
      definition: { source: Catalog, name: kubeflow-org-pytorchjob-v1 }
    resources: []                                 # no Pods yet
status:
  pods: []
  karta:
    phases: [Suspended]
  conditions:
    - { type: Ready, status: "True", reason: NoPods }
    - { type: KartaEvaluated, status: "True", reason: Matched }
```

For a workload no definition covers, the CR has no `karta` blocks and no `status.karta`, and `KartaEvaluated` is False with reason NoDefinition. The enricher already computes the components, the phases and each Pod's component, so the CR carries all three.

### Parent and Child: A Kueue Pod Group

Two bare Pods, train-a-head and train-a-worker, carry kueue.x-k8s.io/pod-group-name: train-a. Kueue creates its Workload train-a with an owner reference to each Pod. The grouping rule:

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

A child, one CR per Pod:

```yaml
apiVersion: workload.nvidia.com/v1alpha1
kind: Workload
metadata:
  name: default-v1-pod-train-a-head
  namespace: default
  labels:
    workload.nvidia.com/parent-uid: d4d4...          # list a parent's children by label
spec:
  root:                                             # the Pod is its own root
    version: v1
    kind: Pod
    name: train-a-head
    uid: b882...
    karta:                                          # the Pod's own definition, not the parent's
      definition: { source: Catalog, name: core-pod-v1 }
      components:
        - name: pod
          kind: { version: v1, kind: Pod }
          instances: [ { replicas: 1 } ]
    resources: []
  parent:                                           # set by discovery from a grouping rule
    group: kueue.x-k8s.io
    version: v1beta2
    kind: Workload
    name: train-a
    uid: d4d4...
    rule: kueue-pod-group
status:
  pods:
    - name: train-a-head
      phase: Running
      karta: { component: pod }                     # from core-pod-v1
  karta:
    phases: [Running]
  conditions:
    - { type: Ready, status: "True", reason: Reconciled }
    - { type: KartaEvaluated, status: "True", reason: Matched }
    - { type: Grouped, status: "True", reason: RuleMatched }   # on a grouped child
```

The parent:

```yaml
apiVersion: workload.nvidia.com/v1alpha1
kind: Workload
metadata:
  name: default-kueue.x-k8s.io-v1beta2-workload-train-a
  namespace: default
spec:
  root:
    group: kueue.x-k8s.io
    version: v1beta2
    kind: Workload
    name: train-a
    uid: d4d4...
    karta:
      definition: { source: Catalog, name: kueue-x-k8s-io-workload-v1beta2 }
      components:
        - name: workload                            # the root, the only component today
          kind: { group: kueue.x-k8s.io, version: v1beta2, kind: Workload }
    resources: []                                   # owns no Pods directly
status:
  children: { count: 2, rule: kueue-pod-group }     # a count, not the list
  pods: []                                          # the Pods stay on the children
  karta:
    phases: [Running]                               # Admitted and PodsReady are True on train-a
  conditions:
    - { type: Ready, status: "True", reason: Reconciled }
    - { type: KartaEvaluated, status: "True", reason: Matched }
```

- Each Pod is in exactly one CR, its child's. The parent's status.pods stays empty.
- The Karta enricher evaluates the parent's definition against the Kueue Workload's own conditions, and the phases go on the parent. Each child is a bare Pod, so the built-in core-pod-v1 definition matches it, and its Pod gets the component pod and its own phases. Today's Kueue definition has only the root component, so the parent adds no component to the child Pods. Giving them a role in the group needs a definition change, like the membership field in step 4 of the build comparison.
- Before Kueue admits the group, the Pods exist but are held by Kueue's scheduling gate. The children show Pending Pods, and the parent is Initializing, because train-a has Admitted False.
- A Kueue Workload for a Job needs no grouping: Kueue makes it a child of the Job, and the Job stays the root, with no parent or children fields.
- Normal workloads (Jobs, PyTorchJobs, Deployments) have no spec.parent and no status.children.

## kli and Headlamp

Decided: kli and Headlamp use the same discovery logic as the controller, packaged as a shared library, instead of keeping their own.

- Without the controller in the cluster, they run discovery once, on demand, over what they list, and build the same tree.
- With the controller and the CR exporter running, they can read the Workload CRs instead and skip discovery. They check the controller's freshness signal first (open question 5): if it is missing or too old, they run discovery themselves.
- A parent shows as one workload that expands to its children. From CRs, the children are listed by the parent-UID label.

The shared library covers the logic, not the configured values. On-demand discovery gets the values that decide a Pod's workload, the grouping rules and the wrapper kinds, in this order:

- When the controller is installed and the user can read its ConfigMap, kli and Headlamp use the values in it. They then agree with the controller on which workload a Pod belongs to.
- Otherwise, they use the defaults: the built-in wrapper list and no grouping rules. If the controller is installed but its ConfigMap cannot be read, they say that their workloads can differ from the controller's.

## Restart, Readiness, and Replicas

The controller keeps no state across restarts by default; everything below follows from that.

- On start, discovery rebuilds the tree from the cluster. The controller reports ready only when the rebuild is done.
- Until then, consumers handle no events. The CR exporter in particular writes and deletes nothing, so a restart cannot delete CRs.
- With several replicas, one is the leader, chosen by leader election. Only the leader writes CRs.
- Every replica builds its own tree, so a standby is warm and failover is a leader switch, not a rebuild. Whether only the leader also serves workload metrics is open question 2.
- Saving the tree for a quicker recovery, and letting kli and Headlamp read the saved copy, is open question 3.

## Configuration

Configuration has a shared part, read by discovery, and one part per consumer. A consumer that is not enabled does not start and costs nothing.

| Area | What it sets | Default |
| --- | --- | --- |
| Discovery (shared) | Namespaces to watch, wrapper kinds to skip when picking the root, root kinds to include or exclude, whether to keep finished Pods | All namespaces except system ones; the exporter's current wrapper list; finished Pods off. The release that replaces today's exporter keeps finished Pods on (refer to Migration) |
| Grouping (shared) | Rules that link workloads to a parent: a Pod selector, the parent's kind, and the Pod label holding the parent's name | No rules. Today's exporter Pod association maps to one rule |
| CR exporter | On or off; whether Karta results go into the CR; labels and annotations to copy | Off. When on: every workload, GPU and CPU |
| Metrics exporter | On or off; the exporter's current metric settings | Same as today's exporter's default |
| Karta enricher | On or off; where Karta definitions come from: the built-in catalog always, Karta objects in the cluster only when enabled | On when the metrics exporter is on, or when the CR exporter includes Karta. Cluster definitions off: only the built-in catalog is used. The release that replaces today's exporter keeps them on (open question 9) |

Wrapper kinds live in the shared discovery part, not in a consumer's settings, because they change which object is the root for every consumer.

## Helm Chart

The controller ships in the existing `karta` chart and replaces today's exporter there in stages. Today the chart installs the exporter as its own Deployment from the `exporter` values. A new `workloadDiscovery` block installs the unified controller instead. The chart renders one or the other, never both, so a cluster does not run two discovery loops side by side.

| Chart part | Today's exporter | Unified controller |
| --- | --- | --- |
| Values | `exporter` | A new `workloadDiscovery` block, laid out like the configuration above: shared discovery, grouping, and one section per consumer |
| Workload | One Deployment, one replica | One Deployment, two replicas with leader election on, so a standby is warm (refer to Restart, Readiness, and Replicas). It keeps the Deployment name and selector labels, because a Deployment's selector cannot change in place and installers check the Deployment by name |
| CRDs | The Karta CRD | Adds the Workload CRD, generated from its API types like the Karta CRD, never edited by hand |
| RBAC | `workloadRules`: list and watch on every resource by default | The same `workloadRules`, plus access to the leader election Lease whenever leader election is on, whichever consumers are enabled, and one rule set per enabled part: Workload CRs and the freshness object for the CR exporter, and Karta objects only when cluster definitions are on |
| Service and ServiceMonitor | Metrics on port 8080 | The same name, port and labels, so existing scrape configs and dashboards keep working |
| Configuration | A ConfigMap rendered from `exporter` | A ConfigMap rendered from `workloadDiscovery`, in the controller's own format |

Owner kinds need list and watch, not only workload kinds. Discovery climbs every owner, and a static Pod's owner is its Node. The default `workloadRules` therefore stays list and watch on every resource, as today. An installer can restrict the list. As today, an owner kind the controller cannot list does not stop it from becoming ready, unless the kind is configured as required: only the Pods that climb through that kind stay unresolved, with a permission-denied reason.

Helm installs the files under `crds/` on the first install and never upgrades them, so the chart's CRD upgrader hook applies them on every install and upgrade. The hook is on by default and picks up every file under `crds/`, so it covers the Workload CRD after its RBAC, which names only the Karta CRD today, also names the Workload CRD. A user who sets `crdUpgrader.enabled=false` applies CRD changes by hand, so a Workload CRD change also ships with an upgrade note.

Upgrade from today's exporter, in three stages:

| Stage | `exporter.enabled` runs | `workloadDiscovery.enabled` runs | What a user does |
| --- | --- | --- | --- |
| Opt-in | Today's exporter | The unified controller | Nothing, or turns `exporter` off and `workloadDiscovery` on to try it. Swapping the two switches back is the rollback |
| Switch | The unified controller, with the `exporter` values mapped | The unified controller | Upgrades with the same values, then moves them to `workloadDiscovery` |
| Removal | Nothing: the render fails with a message | The unified controller | Has moved the values before upgrading |

- Turning on both `exporter.enabled` and `workloadDiscovery.enabled` fails the render, at every stage. The check is on the two switches, not on the blocks, because the chart's defaults always fill the `exporter` block.
- At the switch, the chart maps each `exporter` setting to its place in `workloadDiscovery`, renders only the unified controller, and prints a deprecation note. `exporter.image` is not mapped, because the controller is a new image.
- A setting with no place in the unified controller fails the render with a message naming it, instead of being dropped.
- The opt-in and switch releases keep the metrics the same. Cluster definitions stay on (open question 9), and so do finished Pods, because today's exporter keeps their series and has no setting for it. A user can turn either off in `workloadDiscovery`. The install notes point to the kli check.
- The removal release drops the `exporter` values and today's exporter, together with the flip of the cluster definitions and finished Pods defaults. It fails the render if `exporter.enabled` is still set. Without that check, Helm would ignore the leftover block and the metrics would disappear with no error.

How long the chart keeps the `exporter` values is open question 10.

## Migration

The unified controller replaces the exporter's own discovery in steps, so the exporter's metrics stay available throughout.

1. Build the controller in the Karta repo with discovery, the tree, the Karta enricher, and the metrics exporter.
2. Carry today's exporter Pod association setting over as a grouping rule, so its metrics keep the same workload identity.
3. Ship the controller in the `karta` chart as an opt-in. Today's exporter stays the default path (refer to Helm Chart).
4. Measure the metrics path at 30K Pods, on the opt-in chart: API load, memory, time to reflect changes, drain, and recovery after restart.
5. Switch: the `exporter` values now run the unified controller. The metrics stay the same, so finished Pods and Karta definitions from the cluster stay on in this release, as they are in today's exporter.
6. Add the CR exporter, off by default.
7. Measure the CR path at 30K Pods, with the CR exporter on.
8. Move kli and Headlamp to the shared discovery logic.
9. In a later release, remove today's exporter and its values, and switch finished Pods and Karta definitions from the cluster to off by default (open questions 9 and 10).

Step 9 changes metrics in two ways, and both need planning before it:

- Karta definitions from the cluster. Today's exporter reads them by default, and the unified controller's final default is the built-in catalog only. An exporter user with custom definitions or catalog overrides in the cluster would see Karta status and component metrics change when the default flips. Open question 9 proposes how to stage it.
- Finished Pods. Today's exporter keeps a finished Pod's series until the Pod is deleted, and the unified controller's final default leaves finished Pods out. After the flip, a Pod's series end when the Pod finishes. A user who needs them sets the option that keeps finished Pods. The release note for the flip names the option.

## Delivery Plan

Each row is one pull request, tracked as a sub-issue of [issue #805](https://github.com/dsx-ai-factory/workload-map/issues/805). Needs lists the pull requests that must merge first. The numbers up to 13 match the epic's task list; 14 and 15 are split out of 12, and get their issues when that work is planned.

| PR | Phase | Scope | Needs | Design section |
| --- | --- | --- | --- | --- |
| D | Design | This design | None | This page |
| 1 | 1 | Shared discovery library: the owner climb, merged owner trees, and a filter for Pod changes that can move a Pod | D | Discovery: From Each Pod to Its Root Workload |
| 2 | 1 | In-memory workload tree: reader, notifier, and writer APIs, revisions, and readiness | 1 | The In-Memory Workload Tree |
| 3 | 1 | Controller skeleton: the binary, its configuration, leader election, and the readiness gate | 2 | Restart, Readiness, and Replicas |
| 4 | 1 | Metrics exporter on the tree, compared against today's exporter's output | 3; Karta metrics also 6 | Workload Events and Consumers |
| 5 | 1 | Grouping rules; today's Pod association becomes one rule | 2 | Grouping Workloads Under a Parent |
| 12 | 1 | Helm chart: the unified controller as an opt-in in the `karta` chart, next to today's exporter, and the Workload CRD; updates the Helm Chart Values reference and the install page | 4, 5, 6, 7 | Helm Chart |
| 10 | 1 | Scale test of the metrics path at 30K Pods, before the switch: API load, memory, time to reflect a change, drain, and recovery | 4, 5, 6, 12 | Goals and Non-Goals |
| 14 | 1 | Switch from today's exporter: the `exporter` values run the unified controller, with the value mapping, a deprecation note, and an upgrade guide | 10, 12 | Helm Chart; Migration |
| 6 | 2 | Karta enricher: built-in catalog, cluster definitions as a setting, the kli check | 2 | Karta Enricher |
| 7 | 2 | Workload CRD | D | The Workload CR with Karta Enrichment |
| 8 | 2 | CR exporter, with Karta in the CR as a setting; adds its chart values if 12 has merged | 3, 7 | Workload Events and Consumers |
| 9 | 2 | Freshness signal; adds its chart values if 12 has merged | 3 | Decisions and Open Questions, question 5 |
| 13 | 3 | Scale test of the CR path at 30K Pods, with the CR exporter on: API load, memory, time to reflect a change, drain, and recovery | 8, 10 | Goals and Non-Goals |
| 11 | 4 | kli and Headlamp on the shared library, with the grouping rules and wrapper kinds read from the controller's ConfigMap | 1, 5, 9, 12 | kli and Headlamp |
| 15 | 5 | Remove today's exporter and its values, with a clear failure for leftover `exporter` values; finished Pods and cluster definitions off by default | 14; known installers have moved (open question 10) | Helm Chart; Migration |

The Helm chart is numbered 12 so the epic's existing numbers stay the same. It belongs to phase 1, because migration step 3 ships the controller as an opt-in, but it needs two pull requests from phase 2: the Karta enricher, because today's exporter publishes Karta status and the unified controller must publish it too, and the Workload CRD, which the chart installs.

The scale test is two pull requests, so the switch does not wait for the CR exporter. 10 measures the metrics path on the opt-in chart and must pass before 14 moves exporter users to the unified controller. 13 measures the CR path after 8.

## Alternatives Considered

The other option for the discovery logic was a design built around the Workload CR, which keeps each workload as a CR and uses the CRs as its state.

Decision: discovery is taken from the exporter, judged on discovery only, with Karta set aside.

Why the exporter: it skips wrapper kinds, waits for an owner created after its Pod instead of picking a wrong root, never invents a root for a missing owner, and reads owners only from watched caches, at about 0.3 API requests/s at 10K Pods in the exporter's load test.

Per-CR heartbeat: the CR exporter could rewrite every Workload CR on a timer, so readers can tell a CR is still maintained. The cost grows with the number of workloads: 3,000 workloads with a 2-minute period need about 25 writes/s on a quiet cluster. Rejected: one controller-level freshness signal answers the same question for one write per renew period, whatever the cluster size (open question 5).

## Decisions and Open Questions

Decided:

| Question | Decision |
| --- | --- |
| kli and Headlamp | Use the shared discovery logic; read the Workload CRs when the controller runs with the CR exporter on |
| Workloads Karta knows without Pods | The Karta enricher notifies the tree when such a workload is found or deleted, and when a cluster Karta definition is added or removed (cluster definitions are off by default) |
| CR exporter scope | Configurable, off by default; when on, every workload, GPU and CPU |
| Karta in the CR | Configurable; when on, Karta results are added to the Workload CR |
| Finished Pods | Configurable, off by default: finished Pods are left out. This changes the exporter's behaviour: its Pod metrics keep finished Pods until they are deleted. The release that replaces today's exporter therefore keeps them on, and a later release flips the default together with the cluster definitions default |
| Where it runs | A new controller |
| Per-CR heartbeat | None. CRs are written only when they differ from the tree; freshness comes from one controller-level signal (open question 5) |
| Grouping bare Pods | A generic parent and child link between workloads, from configured rules in the shared discovery. The child stores the link; the parent keeps a count. Today's exporter Pod association becomes one rule |
| Karta definitions | Built-in catalog only by default. Karta objects in the cluster are off; enabling them is a setting, and then a cluster definition overrides the catalog one. Decided after the design review. The release that replaces today's exporter keeps them on, and a later release flips the default (open question 9) |

Still open:

1. Workloads with no Pods when Karta is off. Proposed: an entry goes with its last Pod, or with its last linked child for a grouping parent, even while its root still exists. The alternative, keeping it until the root is deleted, does not survive a restart: the rebuild starts from Pods, so it cannot find a workload that has none, and the CR exporter would delete its CR. The cost is that a workload scaled to zero loses its CR until it has Pods again. To keep it, turn the Karta enricher on: the enricher covers workloads with no Pods, for the kinds a definition covers.
2. Metrics with several replicas. Proposed: every replica builds the tree, so a standby is warm; only the leader serves workload metrics and writes CRs. Other replicas expose no workload series, so Prometheus never sees duplicates, and failover takes a leader switch, not a rebuild.
3. Saving the tree for a quick recovery. Should the controller save the in-memory tree to a file or a ConfigMap, and load it on start before discovery finishes rebuilding? Today a rebuild took 46 s at 10K Pods (the exporter's load test); 2-3 min is estimated at 30K. Points to weigh: a ConfigMap holds at most 1 MiB, so a 30K-Pod tree would need splitting or compression; a file needs a persistent volume to survive a Pod moving to another node; a saved tree is stale on load, so it can only be a starting point, and the CR exporter must still wait for discovery to confirm before deleting CRs. When the CR exporter is on, the Workload CRs could serve as the saved copy instead. A saved copy in a ConfigMap has a second use: when the CR exporter is off, kli and Headlamp can read the tree from it instead of running discovery themselves. A file on the controller's volume does not help them, since they cannot read it. They need read access to that ConfigMap, and they should show how old the saved copy is. The saved copy records when it was saved; whether the controller is still running comes from the freshness signal of open question 5.
4. Today's exporter's store. Does the Karta enricher keep it as a private cache of Karta results, or does the tree replace it?
5. Freshness signal in one place. Instead of a per-CR heartbeat, one small object, renewed by the leader, records the last time the controller confirmed that discovery is ready, its watches are healthy, and the CRs match the tree. The tree is kept current by events, not by periodic scans, so the timestamp means "confirmed current at", not "last full scan". A stalled or stopped controller stops renewing, so readers notice. kli, Headlamp and any other CR reader check it once: recent enough, they trust every managed CR; missing or old, they run discovery themselves. Cost: one write per renew period, whatever the cluster size. Still to decide: the object kind (a Lease, or a small ConfigMap that can also carry the controller version and the enabled consumers), the renew period, and the age at which readers stop trusting the CRs. Proposed: keep it apart from the saved tree of open question 3. The saved tree is large and changes with the cluster; this signal is a few fields rewritten on a timer, and mixing them would make every renew rewrite the whole tree.
6. Grouping limits and naming. Are one level, one parent per workload, a real parent object, and no component on children's Pods enough for the first version? Kueue pod groups and today's Pod association fit them. Should the parent also show expected against present children while a group forms (Kueue's pod-group-total-count)? Proposed: not in the first version. And our CRD and Kueue's are both kind Workload, so kubectl get workloads is ambiguous: keep the name and give ours a distinct short name, or rename the kind?
7. Building the tree: separated or combined (refer to Karta enricher). Two writers (discovery and the Karta enricher) or one builder that takes both inputs? Proposed: separated, with shared watches, a revision guard on Karta results, and definitions as an optional source of grouping rules later.
8. Per-Pod matching. The Workload CR has status.pods\[\].matching: whether the Pod matches the controller's device filters, true for every Pod when no filter is set. The CR exporter covers every workload, GPU and CPU. Should the field stay, filled from a shared device filter setting, so readers can still pick out GPU Pods; be always true; or be dropped? Proposed: keep it, filled from the device use the tree already holds for metrics. Dropping it or making it always true would leave readers no way to pick out GPU Pods.
9. Cluster definitions when replacing today's exporter. Today's exporter reads Karta definitions from the cluster by default; the unified controller's default is the built-in catalog only. Options: flip the default at the switch and document it; keep the old default only for upgrades from the exporter chart; detect Karta objects at install time with Helm lookup, which returns nothing under GitOps tools that render templates without cluster access; or stage the change over two releases. Proposed: stage it, with a check.
   - The release that replaces today's exporter keeps cluster definitions on, so migration step 5 changes no metrics. When the setting is on by default rather than set explicitly, the controller logs a deprecation warning that says the default changes in a later release.
   - A kli check lists the Karta objects in the cluster and the workloads they match, so a user can see whether to set the option before the flip. The chart's install notes point to it.
   - A later release flips the default to the built-in catalog only, together with the finished Pods default. A user who still needs cluster definitions sets the option; everyone else stops paying for the Karta watch and its RBAC.
   Still to decide: the release that flips the default, and whether the warning also fires when cluster definitions are on but the cluster has no Karta objects.
10. Chart values when replacing today's exporter. Keep accepting the `exporter` values for one release and map them to `workloadDiscovery`, keep them for longer, or rename nothing and let `exporter` configure the unified controller? Proposed: map them for at least one release, with a deprecation note, and until the known installers that set them have moved. Remove them in the release that flips the cluster definitions default, so users change their values once.
11. Owners that are not controllers. Discovery follows only the controlling owner, as today's exporter, kli, and Headlamp do. Some operators link a child to its workload only through an owner reference with `controller: false`: a Flink application's JobManager Deployment points to its FlinkDeployment that way, and so does a Strimzi entity operator Deployment to its Kafka. The child then becomes a root of its own, and with a definition for the parent kind the parent shows up as a second, Pod-less workload. [PR #695](https://github.com/dsx-ai-factory/workload-map/pull/695), not merged yet, proposes that `kli get` follow every owner when there is no controller, but discovery needs exactly one root per Pod. Proposed: after the migration, follow the owner when an object has no controlling owner and all its owner references point to one object; with several, follow the one whose kind a Karta definition covers, otherwise stop. It changes `workload_uid` for these workloads' Pod metrics, so it ships as its own change with a release note, not with the switch from today's exporter. Dependencies with no owner reference at all, such as the etcd and MinIO the Milvus operator installs, are a separate case ([issue #685](https://github.com/dsx-ai-factory/workload-map/issues/685)).
