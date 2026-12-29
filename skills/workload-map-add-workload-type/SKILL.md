---
name: workload-map-add-workload-type
description: >-
  Write a Karta definition for a workload type. Use when adding or supporting
  a Kubernetes CRD or workload framework in Karta (Argo Workflow, Volcano Job,
  any operator), or writing, fixing, or reviewing a Karta definition, for a
  cluster, a recorded e2e flow, or the catalog. Not for consuming a
  definition from Go code.
license: Apache-2.0
metadata:
  id: workload-map-add-workload-type
  author: Run:ai <runai-skills@nvidia.com>
  tags: karta, kubernetes, workload-definition
---
<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Add a workload type to Karta

A Karta definition describes one Kubernetes workload type as a tree of
components. Every path is a jq expression. `specDefinition`,
`scaleDefinition`, and `statusDefinition` paths run against the workload
object; `podSelector` and `optimizationInstructions` paths against pod
manifests. Every rule in the steps is a requirement. The reference files hold
the why, the examples, and the operator notes.

## Bundled references

Load these as needed; confirm field names and rules here, never guess.

- `references/technical-guide.md` - schema, status patterns, karta-verify runs.
- `references/sample-index.md` - closest sample and what not to copy (step 2).
- `references/recorded-flow.md` - operator source and step 8 detail.
- `references/troubleshooting.md` - every error and symptom with its fix.
- `references/without-checkout.md` - rules for the cluster-only path.
- `references/ship-checklist.md` - step 8 rules after the catalog entry.

## Choose the workflow first

Before step 1, ask the user two questions. Skip one the request already
answers, and say which answer was taken from it. When no one can answer (an
unattended run), take the catalog contribution in a checkout of this
repository and the cluster-only path elsewhere, and state that assumption.

- What is the definition for: a demo, a development system, or production?
  How much verification does it need?
- Is it for their own use, or a contribution to the Karta catalog?

The answers pick the workflow, not whether a checkout is at hand. Verification
and recording are separate layers. `kli validate` checks the definition, and
karta-verify checks it against workload objects; both work without a
checkout. A recorded e2e flow is the layer above them: it exercises the
definition against real operator behavior, frame by frame, and keeps the
result for regression testing. Recording needs the repository.

- Cluster only, no checkout. For a demo, or when the user declines recording.
  Steps 1 to 7 run as `references/without-checkout.md` says, and step 8
  creates the Karta on the cluster. Validate with `kli validate`, and use karta-verify to
  check the definition against workload objects.
- Own use, recorded. Recommended for a development or production system,
  where correctness matters beyond a demo. Clone
  `https://github.com/dsx-ai-factory/workload-map.git`, run every step there,
  and record the flow as step 8 describes, without the catalog entry. Then
  create the Karta on the user's cluster.
- Catalog contribution. The repository workflow and the recorded flow are
  required: step 8 in full, shipped as a catalog entry in a pull request.

Cluster-only for a development or production system: say once that a
recorded flow is stronger, and name in the summary what was not recorded.

In a checkout, run every `go run ./hack/karta-verify` below from the
`karta/sdk/` directory, where file arguments resolve: a definition under the
repository's `docs/catalog/` is `../docs/catalog/<file>.yaml`, and any other
file needs its path relative to `karta/sdk/` or an absolute path.

### Without a checkout

Before any step on the cluster-only path, or whenever no checkout is at
hand, read `references/without-checkout.md` and follow it. It installs `kli`
and names what replaces each repository command in steps 2, 6, 7, and 8. Its
rules are requirements, like the steps below. Two of them in brief:

- Never suggest `go install` for `kli`. Install it with Homebrew, or from a
  release archive checked against `checksums.txt`.
- Before creating a Karta on a cluster, check with `kubectl` that no Karta
  covers the kind, then use `kubectl create`, never `kubectl apply`.

## Workflow

### 1. Gather the target facts first

Do not write anything until these facts are known, from the target CRD source
or documentation.

Inputs. Ask the user for them when there is a user and a cluster; otherwise use
the offline sources.

- The CRD schema (`kubectl get crd <name> -o yaml`, or the operator's API
  types).
- At least one real CR (`kubectl get <kind> <name> -o yaml`), ideally one
  running and one finished. Optional, but only step 7 on a real CR proves a
  path resolves.

Sources:

- Offline: the release manifest or chart CRDs, the API types (`pkg/apis/`,
  `api/`), and the controller code that writes status. Grep it for the
  condition type constants and phase setters (`markRunning`, `markCompleted`,
  `SetPhase`). When the phase is computed from several inputs, grep for the
  function that returns it (`func Calculate.*Phase`) and copy its order of
  checks into the mapping comments.
- Confirm condition and label names in a shallow clone at the pinned tag
  (`git clone --depth 1 --branch <tag>`), not from documentation alone. The
  controller code that assigns the phase or conditions is the source of truth
  for step 5, not the CRD enum.
- Inspect the local clone's release workflow or guide to identify the tag
  repository, namespace, channel, and installed artifact. Pin the newest
  eligible release whose Kubernetes and API requirements fit the suite; a
  newer tag alone does not establish support or compatibility. It becomes
  `<NAME>_VERSION` in step 8. A Helm-installed operator pins the chart version:
  check that its `appVersion` is the tag the source was read at, and note any
  difference next to the pin. Explain non-obvious release rules in the
  operator's `check-updates.sh`, linking to the inspected upstream commit.
- An operator already in `hack/e2e/global.env`: read the source at that tag and
  leave the pin alone. A bump re-records every flow of that operator.
- A Kubernetes builtin (apps, batch, core): do not clone kubernetes/kubernetes.
  Read the status type from the `k8s.io/api` module cache, and the controller
  with its `util/` counter helpers at the `KIND_NODE_IMAGE` version in
  `hack/e2e/global.env` (commands: Kubernetes builtins in
  `references/recorded-flow.md`). Grep it for `Status.Conditions` before mapping
  any condition.

Proceed without a CR if there is none. For a catalog definition, take the CR
from the step 8 cluster: install the operator, point the shell at that cluster
(Named clusters in `hack/e2e/README.md`), run `make e2e-up`, `kubectl apply`
a running manifest, save the CR (`-o yaml`) and one pod (`-o json`), and
delete it before recording.

Establish:

- The full GVK. All three parts are required; only core `Pod` may omit the
  group.
- The real statuses: exact condition types with their status and reason
  values, or the phase strings, as the controller sets them. Never invent one.
  Drop a condition named elsewhere that the controller never sets (a `Running`
  condition on a CRD that only writes `Complete` and `Failed`). Derive that
  state from fields the controller writes; say so in the builder comment and
  the summary.
- The spec values a rule branches on, from the validating webhook as well as
  the types. A value the webhook rejects (CloneSet `OnDelete`) or the API lacks
  gets no rule and no flow; name it in the summary.
- Where the pod template lives, and one role or several. Take the role list
  from the controller loop that walks the roles, not the documentation. It
  includes deprecated aliases, whose pods need a component too.
- How replicas are expressed, if at all.

Detail: Reading the operator source in `references/recorded-flow.md`.

### 2. Start from the closest sample

Find the row for the workload shape in `references/sample-index.md` and copy
that definition from `docs/catalog/` as the skeleton. Change the GVK, the
paths, and the status mapping. Skip what the Do not copy table lists for it.

### 3. Pick one specDefinition pattern per component

Set exactly one per component:

- `podTemplateSpecPath` for an embedded PodTemplateSpec (a Job's
  `.spec.template`).
- `podSpecPath`, with optional `metadataPath`, for a bare PodSpec.
- `fragmentedPodSpecDefinition` for scattered pod fields. List only paths that
  exist. Each must be assignable, since it is written too: a `//` fallback
  writes into whichever branch the read resolved. Model a default plus an
  override as a multi-instance component. With no assignable path, use a
  read-only projection and say in a comment that writes through it fail. When
  an optional full template sits next to the scattered fields, use the
  scattered fields and say in the builder comment that the template is not
  read.

A component may have no spec definition when it only models ownership or scale.

Multi-instance:

- A component whose spec or scale paths can return more than one value, or
  zero, needs `instanceIdPath` plus `componentInstanceSelector`.
- Roles that are optional map keys (`.spec.tfReplicaSpecs`): one
  multi-instance child keyed by the map, never a fixed child per role.
- `keys_unsorted` passes the validator but fails at runtime. Check an
  `ascii_downcase` id against the real pod label. Karta walks map keys sorted:
  test with `jq -S . cr.json | jq '<expr>'` or karta-verify.

Detail: Spec definitions, Read-only projections, Multi-instance components in
`references/technical-guide.md`.

### 4. Write null-safe jq paths against the correct resource

- Absolute paths, starting with `.`.
- In status expressions, default every field that can be absent to what its
  absence means to the controller: an `omitempty` counter is 0
  (`(.status.active // 0)`), never the desired count.
- Spec and scale paths stay plain (`.spec.parallelism`,
  `.spec.tasks[].replicas`), even for `omitempty` fields, so they can be
  written. Never put a default after an iterator. An absent field reads null
  (`replicas=<none>`, accepted by `--strict`): leave `replicas` out of that
  prediction and name the controller default in the builder comment. A count
  derived from several fields stays a read-only formula.
- Iterate an optional list with `[]?`: `[]` on null fails the whole tree.
  A spec or scale path through `[]?` is still plain and writable.
  Test an optional boolean with `== false` or `has`, never `//`, which treats
  `false` as missing (`.spec.active // true` reads `false` as active).
- No assignment or update operators, `del`, `..`, `range`, `paths`, `recurse`,
  `walk`, or `repeat`. Read-only navigation and standard builtins only.
- Test each path with jq against a real manifest before committing it:
  `kubectl get <resource> -o json | jq '<expr>'`.

Detail: Scale definition and jq safety rules in `references/technical-guide.md`.

### 5. Map real conditions or phases to Karta statuses

`statusDefinition` is required on the root. It maps the workload's conditions
or phases to `Initializing`, `Running`, `Completed`, `Failed`, `Degraded`,
`Suspended`, `Suspending`, or `Resuming`. A frame no rule matches reads
`Undefined`.

Matchers:

- `byConditions` with a `conditionsDefinition`: all conditions in one entry
  must hold, and each needs a `status` or a `reason`. It matches only a
  condition that exists; for "not yet written or not True", use `byExpression`
  over `.status.conditions // []`. Set all four `*FieldName` fields: offline
  tools apply no defaults, and with `path` alone nothing matches.
- `byPhase` with a `phaseDefinition`.
- `byExpression` (jq plus an expected result string) for state in status
  fields, such as a controller that reports only counters.
- Rules under one status are OR'd; one matcher setting several kinds ANDs
  them. Map only the statuses the workload reports.

One status per frame:

- `Undefined` is only for frames before the controller's first status write,
  unless created held (Suspended, below). After it, a starting signal (`Ready`
  Unknown, a provisioning condition False, a pre-ready state, counts at 0) is
  `Initializing`.
- Every settled rule requires a field the controller's first write sets:
  `(.status.observedGeneration // 0) > 0` when it sets that, else the field
  it does set (`.status.replicatedJobsStatus`).
- Check every pair that should be exclusive (Running and Suspended, Running and
  Degraded): guard on a field the controller changes between them. When
  suspending changes neither phase nor conditions, AND
  `(.spec.suspend // false) | not` into `Running` and `Initializing`.
- A phase derived from a spec field: let `Suspended` also match the field with
  an empty phase, and AND the field's negation into `Initializing`.
- A flag read before the phase switch, with the controller's own Suspending and
  Resuming phases: a frame with the flag set and a phase it will suspend from
  maps to `Suspending`, the paused phase with the flag cleared to `Resuming`.
  Mirror both in the flow with an `AnyOf` helper (add it when missing).
- A rule that negates a phase list (`IN(...) | not`) also matches the empty
  phase; say so in the builder comment.
- A condition set once and never cleared: AND the absence of every later
  condition into its rule, and keep the condition itself required. Do not add
  a no-status rule only to fill the no-status frame. Do not copy the PyTorchJob
  or MPIJob `Initializing` rule.
- Trace every condition one reconcile writes together. When two terminal
  conditions can be True at once, guard `Completed` with the absence of
  `Failed=True` (or the reverse, per what the controller treats as final) and
  mirror it in the flow.
- A polling loop next to the reconcile: when the reconcile writes its copy of
  the conditions after starting the loop, that late write can undo the first
  poll for one frame. Declare that dip `Optional()` in the flow between the
  advanced state and the next one, with a comment.
- A loop that writes a cached copy can write a stale pause condition back after
  a resume. For pause intent in a field the controller only reads, match
  `Suspended` on that field and the condition together, parsed as the
  controller does, and AND its negation into every other rule. Drop a flow
  only when no field tells the states apart; keep the action and name it
  unproven in the builder comment.

Failed and Degraded:

- Reserve `Failed` for a state the controller does not leave without a spec
  change. An error the next good poll clears is `Degraded`. When one condition
  carries both, split it by reason and mirror the split in the flow with a
  status-plus-reason predicate.
- Judge by what ends the state, not by whether the controller retries. An
  error whose usual cause needs the user to change the spec (an image that
  does not exist, an invalid config) is `Failed` even while the controller
  keeps retrying. `Degraded` is for a fault that clears without a spec change.
- Map `Degraded` only on a field that a fault sets, normal progress does not,
  and the controller clears on recovery (a failure condition, an error reason,
  a restart count). Leave a never-cleared condition unmapped and say in the
  builder comment that a consumer wanting the fault reads it directly. A
  `Degraded` flow fires the fix and ends `Running` when the kind cluster can
  reach it.
- A progress deadline (`ProgressDeadlineExceeded`) is `Degraded` only when the
  controller restarts its clock on progress and on each new rollout or scale
  (Deployment). Otherwise healthy progress trips it (CloneSet): leave it
  unmapped. Never map it to `Failed`.
- A counters-only controller maps some-but-not-all ready to `Initializing`.
  Do not copy the StatefulSet sample's `Degraded` rule or its `Optional()` dip.
- Every builder comment says whether `Degraded` is mapped. If not, name the
  fault signals the controller writes and the status each reads; if it writes
  none to status, say so and name any counter a reader could take for one.
  Read the controller branch before saying why it is not one.
- A condition written while pods are recreated needs no rule when a guarded
  rule already maps the frame. Say in the builder comment which rule carries it
  and that it is unrecorded.

Spec-driven branches:

- A settled state that owes no pods reads `Running`; do not add a desired > 0
  guard. Record it when the kind cluster can reach it, else name it unrecorded
  in the builder comment.
- Read the spec fields that choose how the controller progresses (update
  strategy, partition, pause, restart policy) and check every rule under each
  value, with the default for an absent field. Say where the default comes
  from: API defaulting, a webhook, or the controller. Under a StatefulSet's
  `OnDelete`, updated below desired is settled. Record one flow per value a
  rule branches on that the kind cluster can reach, and name unrecorded
  branches in the builder comment. Before calling a failure branch
  unreachable, try an admission rejection (Spec-driven branches in the
  technical guide). Check feature gates the same way and name any no rule
  covers.

In-flight phases:

- Only `Suspending` and `Resuming` are in-flight. A phase of a transition the
  controller always completes maps to the status it ends in; say so in a
  comment. Never leave it unmapped.
- Map `Suspending` or `Resuming` only to a phase or condition the controller
  writes for the transition, or the flag-before-phase case above. A flag the
  status has not caught up with is lag: the frame keeps the last status.
- An in-flight phase whose exit is picked from fields on the object: one
  matcher per exit, `byPhase` plus a `byExpression` on those fields (with
  defaults), each under its end status. Mirror the split in the flow predicates
  and record each exit the kind cluster can reach. Do not absorb the frame with
  an extra `Optional()` step.
- A pause through a separate object, not a spec field: map the resumable
  paused phase to `Suspended` and its draining phase to `Suspending` without a
  `suspendDefinition`, and say why in a comment. Leave `Resuming` unmapped when
  its phase is one another transition also writes. The recorder only patches
  the workload, so reach the paused state through an in-CR trigger.

Scale and suspend:

- No count in the spec: no `scaleDefinition`. Never write `replicasPath: 1`;
  `replicas=<none>` is not a warning. Leave out an implied count and a
  status-only count the same way.
- Bounds on how many child objects run go on that child with no
  `replicasPath`. Never put bounds in one unit next to a `replicasPath` in
  another.
- Search the CRD for min and max bounds (an autoscaling or elastic policy); a
  per-role gang minimum goes in `minReplicasPath`.
- A suspend action `value` is JSON-encoded (`'"on"'`, `"null"`). Say in the
  builder comment what the controller stops. A hold honored only before start
  is still a suspend, recorded with a manifest created held.

Detail: Status mapping patterns, and the Status, Scale, and Suspend
definitions in `references/technical-guide.md`.

### 6. Validate the definition

Always run the validator. Do not hand back a definition that has not passed.

```bash
go run ./hack/karta-verify --karta <definition.yaml>
```

With no checkout, run `kli validate <definition.yaml>` instead; it runs the
same validator.

On a non-zero exit, look the message up in `references/troubleshooting.md`, fix,
and rerun. Confirm by hand what it cannot check:

- Pod selectors reference pod fields. Selectors of the same kind are mutually
  exclusive across components; different kinds may coexist. Verify role-label
  keys against the controller's real pod labels. Two roles sharing a label are
  told apart by a key only one carries (key existence). Prefer a label set at
  pod creation over one written later by status reconciliation. Selectors stay
  unproven until the step 7 pod check.
- Conditions and phases match the real API.
- Every gang `componentName` names a defined component; the validator checks
  only the deprecated `podGroups`, so check `podGroup.subGroups` by hand. Never
  gang a role with the role whose running pod creates it. A creator with no
  `scaleDefinition` takes its children's count (`CalculateSubtreeScale`); name
  that in the builder comment.
- An `idPath` that reads the pod spec gets a comment saying when it returns
  null.
- Replica counts describe the right tree level, and siblings agree.

Detail: Pod selectors, Scale definition, Optimization instructions,
Validation checklist in `references/technical-guide.md`.

### 7. Run the definition against a real CR

Required for a catalog definition. Skip it only when no CR exists; say so in
the summary and state what is unverified. A CR written from the controller
source (one per mapped phase plus one with no status) and a pod built from its
pod label code are stand-ins; every run on them counts as unverified.

- The CR with no status, and each step 8 testdata manifest as written, must
  read `Initializing`, `Undefined`, or, when created with the suspend flag set,
  the status step 5 gives that frame; never `Running`. Predict a no-match frame
  as `status: [Undefined]` and run it without `--strict`.
- Predict before running: the status, and per component instance the replicas
  and container names, from the CR's own numbers, never from an existing
  definition. Keys run from below the root, `/` between levels: `name`,
  `name[instanceId]`, `group/leader`, `raycluster/head`. Bounds are
  `minReplicas` and `maxReplicas` (not the printed `min`/`max`; unknown
  fields are ignored). Never list the root; a root-only definition predicts
  `status:` alone; check root paths with jq. Predict the one status the frame
  should read; an extra status is an overlap to fix, never one to predict.
- Run from `karta/sdk/` with absolute paths:

  ```bash
  go run ./hack/karta-verify --karta <definition.yaml> \
    --workload <real-cr.yaml> --predict <predictions.yaml> --strict
  ```

  With no checkout, run from any directory with the public module form
  (`references/without-checkout.md`) in place of `./hack/karta-verify`, with
  the same flags.

- Reconcile every mismatch and warning. Decide whether the path or the
  understanding of the CRD is wrong first. Never edit the prediction just to
  pass, and never adjust the checklist; look the symptom up in
  `references/troubleshooting.md`, fix the path, and rerun.
- Done means exit 0, with `--strict` unless a case in this step runs without
  it.
- Use a CR that defines its items inline for `--strict`. A CR that only
  references them reports zero instances: run it without `--strict` and state
  the expected zero in the summary.
- A `fragmentedPodSpecDefinition` with no container path goes on the
  component whose pods it describes, even when the root is not extracted. Check
  its paths with jq, run without `--strict`, and predict
  `podSpec: true` with no `containers`. Expect one `no containers` warning per
  such child and no other; never point `containerPath` at the role spec to
  silence it.
- Run against a CR in another state (completed or failed) when one exists.
- Multi-instance: run against a CR whose array has two entries (a hand-written
  scratch CR is fine).
- Run against a CR that omits each optional role. A fixed-field role (a KServe
  transformer) warns when omitted: run without `--strict`, expect one warning
  per omitted role. A map-keyed role is a multi-instance child (step 3).
- Pod selectors: evaluate every `podSelector` path and `groupByKeyPaths` entry
  with jq on a real pod
  (`kubectl get pod -l <owner label> -o json | jq '.items[] | <path>'`, or the
  pod saved in step 1). The `componentTypeSelector` must match, and the
  `idPath` must return an instance id karta-verify printed. With no selectors,
  check the owner chain; the component `ownerRef` names the `controller=true`
  owner.

karta-verify proves the read side only: keep every spec, scale and suspend
path plain (step 4) and say in the summary that writes are unproven (The
write round trip (planned) in `references/technical-guide.md`).

Output and scratch:

- Report the run output with the definition.
- Keep predictions and scratch copies in `mktemp -d`, else in a git-ignored
  directory that is not a checkout (`git check-ignore -v <dir>`): `<scratch>`.
- When the exit code matters (2 mismatch, 3 warnings), build `<scratch>/verify`
  and read `$?` unpiped (karta-verify runs in `references/technical-guide.md`).

### 8. Ship the recorded flow

The definition is not done until a recorded flow proves it. Catalog
Definitions in `CONTRIBUTING.md` lists the deliverables. Why, commands, and
examples: `references/recorded-flow.md`.

On the cluster-only path, step 8 is the cluster check and `kubectl create`
in `references/without-checkout.md`; nothing below applies.

On the own-use recorded path, skip the catalog entry: no Go builder, no
`catalog.go` registration, no `README.md` row, no pull request. Do the
operator install, the flow, the manifests, the recording, and every check
after it below. What the builder comment would hold goes in a comment at the
top of the definition file. Two differences:

- Place the definition at `docs/catalog/<name>.yaml` in the checkout, `<name>`
  as the catalog names it (the Step 8 bullet in `references/without-checkout.md`), with
  the same `KartaName` and `KartaFile` in the flow's `recorder.Fixture`. The
  replay suite reads the definition from `docs/catalog/` by file name, so a
  file elsewhere records but does not replay. `make generate-samples` deletes
  every file there with no builder: keep the source copy outside the
  checkout and copy it back after.
- Run the Before `make check` list in `references/ship-checklist.md` except
  `make check` itself and the commit: the untracked definition fails its
  `validate` step.

Then create the Karta on the user's cluster (the Step 8 bullet in
`references/without-checkout.md`) and keep the checkout: re-recording after an
operator upgrade or a definition change is how the definition stays proven.

The catalog entry, operator install, flow, testdata manifests, recording, and
the checks before `make check`: read `references/ship-checklist.md` before
writing any file under `karta/sdk/pkg/catalog/`, `hack/e2e/`, or `test/e2e/`,
and follow every rule in it.
