<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Step 5 checklist: status, scale, and suspend rules

The rules for step 5 of `SKILL.md`: the matchers, one status per frame,
`Failed` and `Degraded`, spec-driven branches, in-flight phases, and scale and
suspend. Every rule below is a requirement, like the steps in `SKILL.md`. The
why and the examples are in Status mapping patterns, and the Status, Scale,
and Suspend definitions, in `references/technical-guide.md`.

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
- A workload created with the flag set: before the controller's first write
  it reads `Suspended`. Until it first runs, follow the phases the controller
  writes for it, and the flag alone never maps it to `Suspending`; tell that
  it ran from a field the controller sets when it starts (RayJob
  `.status.dashboardURL`). Once it has run, the rule above applies.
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
  controller does, and AND the negation of that field-and-condition match into
  every other rule. A frame with the field set and the condition not yet
  written keeps its last status. Drop a flow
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
- A controller that keeps a rolled-out signal through a scale (Deployment
  `Progressing` with reason `NewReplicaSetAvailable`): map `Running` on that
  signal and AND its absence into `Initializing`, so a scale of a rolled-out
  workload stays `Running`. Do not derive `Running` from counters there.
- A counters-only controller maps some-but-not-all ready to `Initializing`,
  and a scale up or down too, until the replica and ready counts equal the
  desired count and the updated count reaches what the update strategy
  expects: the desired count by default, the controller's expected count for
  a partitioned rollout (CloneSet `expectedUpdatedReplicas`), and no check
  under `OnDelete`.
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
