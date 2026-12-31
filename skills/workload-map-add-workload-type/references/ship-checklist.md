<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Step 8 checklist: catalog entry, operator install, flow, and recording

The rules for step 8 of `SKILL.md`: the catalog entry, the operator install,
the flow, the testdata manifests, the recording, and the checks before
`make check`. On the own-use recorded path, skip the catalog entry. Every rule
below is a requirement, like the steps in `SKILL.md`. The why, the commands,
and the examples are in `references/recorded-flow.md`.

Catalog entry:

- The source is a Go builder, `karta/sdk/pkg/catalog/kartas/<name>.go`, registered in
  `karta/sdk/pkg/catalog/catalog.go`. `make generate-samples` writes `docs/catalog/`;
  never hand-edit it. Rerun steps 6 and 7 on the generated file.
- The builder comment holds what code cannot show: the controller's order of
  checks, why each guard exists, what is unproven, the unmapped fault signals.
  It names what an action or a write through an exposed path does not do (a
  feature gate, a spec field that overrides the path at pod creation). Do not
  restate paths. Stay within 3 to 26 `//` lines, summary included, by cutting
  what the fixtures and flow comments show, never those items.
- Add a Pre-built Karta Definitions row in `README.md` for an operator-backed
  kind; none for a builtin.

Operator install under `hack/e2e/`:

- A builtin needs no install scripts, pin, or `up.sh` entry: `make e2e-up`
  with `WORKLOADS=none`, `make record-e2e` with `WORKLOADS=<label>`.
  `Fixture.Operator` equals the first `Label`; the second label is `builtin`.
  Its fixtures land under the Kubernetes version, `v1.34.0`.
- A new operator follows Adding an operator in `hack/e2e/README.md`:
  `hack/e2e/operators/<name>/{install.sh,verify.sh,check-updates.sh,smoke.yaml}`, `<name>` the
  upstream project's short name (`kuberay`, `spark-operator`), a
  `<NAME>_VERSION` pin in `global.env`, a `version_of` case and an
  `ALL_WORKLOADS` entry (install order) in `up.sh`, and `deps_of` only when it
  needs another operator first. With no `deps_of` and no dependents, it goes
  last in `ALL_WORKLOADS`.
- Every external operator also needs an executable `check-updates.sh`,
  aggregate registration, and offline tests. Follow
  [the checker contract](../../../hack/operator-updates/README.md#add-an-operator).
  Infrastructure modules live under `hack/e2e/infra/<name>/`, with the same
  install/verify/checker scripts and smoke manifest. `up.sh` invokes them
  before dependent workloads. Update checks report candidate tags and do not
  replace smoke or compatibility validation. Kubernetes builtins and locally
  built Karta are exempt.
- A new kind for an installed operator reuses its directory and keeps the pin,
  `version_of`, and `ALL_WORKLOADS`. Extend any `install.sh` flag that gates
  which kinds the controller serves. Add `<kind>-smoke.yaml` and a second
  `run_smoke` line in `verify.sh`.
  Reuse its update checker too; extend it for any separately versioned
  component the installation adds.
- `verify.sh` drives the smoke manifest to a terminal or stable state with
  `run_smoke` on the fully qualified resource, `<plural>.<group>/<name>-smoke`;
  a bare `job/` resolves to `batch/v1`. A workload that never settles and
  proves pods on an object it creates gets the hand-written sequence (verify.sh
  in `references/recorded-flow.md`), each step captured in `rc` so the delete
  always runs, and a comment saying why `run_smoke` is not used.
- Check which namespaces the controller and its webhooks watch (a
  `--namespaces` flag, a `jobNamespaces` chart value, a webhook
  `namespaceSelector`) and widen each to cover the recorder's generated
  namespace (chart: a co-located `values.yaml`). When that value also renders
  per-namespace RBAC or a service account, keep `default` listed for the smoke
  test.
- Pods with no permissions upstream: a co-located RBAC manifest applied from
  `install.sh`, with a comment that it is scoped to the test cluster. Other
  cluster-scoped or shared objects the flows need: same way, with
  `apply_with_retry` and a comment naming their users.
- Namespaced objects the pods need: a ClusterRole in the RBAC manifest, the
  objects created in the flow's `BeforeAll` through a helper in
  `test/e2e/flows/setup_test.go`, and any new API group registered in
  `suite_test.go`. A CR with no pod template takes the Manifests pod
  conventions in that object.
- Pin the manifest by preference: release asset, raw manifest at the tag,
  kustomize base at the tag, Helm chart. Tags as upstream spells them; chart
  versions without `v`. An asset name without the `v` is derived with
  `${<NAME>_VERSION#v}`, noted next to the pin. List assets with
  `gh release view` before writing a URL, then `curl -fsSIL` the listed one.
  Apply manifests with `--server-side`.
- A remote kustomize resource must be a directory; copy a single file locally.
  An operator the suite installs separately is dropped from an upstream bundle
  (a co-located kustomization or the chart values) and added to `deps_of`.
- A one-shot webhook cert Job: `kubectl wait` for it to complete before
  `rollout_wait`. A pod webhook with `failurePolicy: Fail` admits every later
  pod: `rollout_wait` on a readiness check that covers it, with a comment.
- Grep the manifest (chart: `helm template`) for `kind: Namespace` and
  `namespace:`. With neither, create the namespace and apply with `-n <ns>`;
  after a failed install on a reused cluster, delete what landed in the wrong
  namespace first. A chart that renders its own Namespace owns it: install as
  upstream documents, usually without `-n` or `--create-namespace`, and do not
  turn that Namespace off.
- Preload a large image with the pinned upstream reference as both arguments,
  `preload_image "${img}" "${img}" || warn "..."`, and keep testdata on it.
- A temp dir in `install.sh` must not be `local`; assign it before
  `trap 'rm -rf "${tmp}"' EXIT`.
- While fixing, run `install.sh` and `verify.sh` directly, with the shell
  pointed at the test cluster (Named clusters in `hack/e2e/README.md`).
  Run `make e2e-up` once at the end; it writes
  `.installed-versions-<cluster>`.
- `make lint-shell` must pass on the new scripts. Run `make test-e2e-updates`
  for the offline Go tests, including executable checker and aggregate
  registration coverage for new workload and infrastructure operators.

Flow under `test/e2e/flows/` (read `test/e2e/recorder/README.md` first):

- One Ginkgo file whose `recorder.Fixture` `Operator` equals the directory name
  under `hack/e2e/operators/` (a builtin has none; see above); a mismatch
  silently files the recording under the Kubernetes version. Check the path the
  recorder prints on save: the operator's `version_of` string, so a second
  version directory beside `v1.34.0` is expected.
- The operator name is the first `Label`; a multi-kind operator adds the kind
  as the second. The testdata directory and object names use the lowercase kind
  (a single-kind operator may use its name). When that collides with a builtin
  or another catalog entry, use the upstream short name for the second label,
  testdata directory, object names, and root component name (else the
  lowercase kind) alike.
- Predicates read the CR's fields, never Karta. Each `AddState` predicate holds
  on exactly the frames its `statusMappings` rule matches, step 5 guards
  included.
- Reuse the helpers in `test/e2e/flows/predicates.go`; add a named predicate
  only when none fits. `CondReason` requires True; `CondNotTrue` also matches
  Unknown. A missing shape (status plus reason, condition absent, any-of,
  negation, at-most with absent as 0) is added as a generic helper next to the
  existing ones, not a workload-specific one. Never name a helper `Not`, `And`,
  `Or`, or `Equal`. To reuse a named predicate on another path, add a path
  parameter, keep existing callers on the old path, and compose extra guards
  with `AllOf`. A state judged by comparing several counters gets one named
  predicate per state.
- Prove the predicates offline first: a scratch `TestX` in `test/e2e/flows`
  decodes each step 7 CR through `yaml.YAMLToJSON` (never plain
  `yaml.Unmarshal`) and asserts exactly one predicate holds, naming the status
  karta-verify printed. Delete it afterwards (Proving predicates offline in
  `references/recorded-flow.md`).
- A reason no recording can show stays mapped, stays out of the predicate, and
  is named unproven in the builder comment.
- `AddState` order decides only a frame two predicates match: least to most
  advanced, last match strongest. Declare `Suspended` first when the
  controller leaves the condition after a resume, last when it flips it to
  False.
- Mark a step `Optional()`, with a comment saying why, when the controller may
  skip it; a dip it always writes is required (State order in
  `references/recorded-flow.md`). Check each fixture's first frame after the
  first run. If a no-status rule exists and the first frame already carries
  status, keep the rule and say in the builder comment no recording proves it;
  with no such rule, say an object with no status reads `Undefined`.
- Declare a revisit only when the controller source can produce it, described
  as allowed, not predicted. Do not copy a sibling flow's revisit.
- Raise the 3 minute deadline with `SetTimeout` only when a run hits it, with a
  comment saying why.
- Actions are generic merge-patch helpers in `test/e2e/flows/actions.go`, not
  named after the workload; suspend and resume share them, side by side. An
  action other than suspend, resume, or scale needs an `ActionType` constant in
  `test/e2e/recorder/flow.go`. A pod template rollout or rerun uses
  `Annotate(key, value, path...)`, a merge patch at any annotations map, with
  `ActionRollout` (`"Rollout"`); add them when missing.
- A `suspendDefinition` that can pause a running workload needs a flow
  `Reaches(Running).Do(<suspend action>)` then `Reaches(Suspended)`; the resume
  is optional.
- A write through an exposed path that makes the controller rerun the
  workload needs a flow that patches it from Running and walks back to Running.
- Gates. A `With()` or `Do()` step must be reached, in order: gate only the
  terminal step or a step whose frame always appears, and never pair `With()`
  with `Optional()`. A `Do()` whose predicate reads a spec field is gated on a
  field only the controller writes. A terminal status shared with an in-flight
  phase is gated on the CR field.
- A `Do()` state that is also terminal gets a terminal `With()` on a field the
  action changes and the controller echoes, or, when it echoes none, ends on a
  later state only the action leads to; confirm `STATE` frames follow the
  `ACTION`. With a string or absent `observedGeneration`, the `With()` gate is
  the only protection against a late write.

Manifests under `test/e2e/flows/testdata/<workload>/`:

- Name objects `karta-e2e-<workload>-<flow>`; set `namespace: default`.
- Pin image tags, declare requests and limits, add the SPDX header, and keep
  the pod alive past the Running check: `sleep infinity` when it never
  completes, `sleep 300` for a Job that must hold Running. A workload that
  cannot sleep holds Running by its work size: measure how long in the first
  recording and say so in the manifest comment.
- Do not tolerate the control-plane taint. To make one pod of a per-node
  workload differ, branch on `spec.nodeName` from the downward API
  (`*-worker2`); keep it unready by failing its readiness probe, not by exit.
  Say in the flow comment that the recording cannot tell that settled partial
  frame from a transient one.
- Set `automountServiceAccountToken: false` unless the pods call the API
  server.

Record on an isolated cluster, set up as Named clusters in
`hack/e2e/README.md` describes. `make e2e-up` creates a local kind cluster
for the recording, and `make e2e-down` deletes it. Before `make e2e-up`,
show the user the command with its `CLUSTER_NAME` and run it only after the
user confirms. That confirmation covers the `kubectl apply` and
`kubectl delete` commands below on that cluster; before each, check that
`kubectl config current-context` names that kind cluster, never a shared or
production one:

```bash
make e2e-up CLUSTER_NAME=<name> WORKLOADS=<operator>
make record-e2e CLUSTER_NAME=<name> WORKLOADS=<operator>
```

- Use the same `CLUSTER_NAME` on every `make` call. The cluster stays up
  until the checks after recording are done; teardown is the last step below.
- Before recording, `kubectl apply --dry-run=server -f` every testdata
  manifest. Retry a connection refused.
- A new kind on a multi-kind operator passes the kind label to `record-e2e`
  (`WORKLOADS=tfjob`); `e2e-up` takes the operator name, or `none`.
  `FLOW="<a>|<b>"` re-records only those flows; after a change to a rule or a
  predicate, re-record every flow of the kind. `E2E_LABELS` takes a raw Ginkgo
  label expression.
- On `required state ... missing or out of order`, an action step that never
  advances, or `Ran N of M Specs` below the `It` count, apply its row in
  Recorder and e2e in `references/troubleshooting.md`; never drop a flow before
  checking for a stale writer.

After recording, with the cluster still up (yq commands for each check:
Reading fixtures in `references/recorded-flow.md`):

- Rerun step 7 on the last frame of the flow's terminal state.
- Every fixture ends with `succeeded: true`. `phases` lists the predicates that
  matched a frame; in a new fixture every `STATE` frame after the controller's
  first status write lists one, and the frames before it read Undefined and
  match none. Two mean the predicates overlap: run karta-verify on that frame,
  fix the overlap (step 5), and re-record. Check the `phase:` values; a flow
  that stops one frame early still succeeds.
- Check every builder comment claim against the frames; rewrite it as observed
  or mark it unproven. A reset or clear claim needs a frame where the field was
  set before the action. Trace pod claims to the code and check them on the
  hand-applied pod.
- `kubectl apply -f` one testdata manifest and wait until it settles. Check
  selectors and `groupByKeyPaths` (or the owner chain) with jq on its pod.
  Save its CR as a second step 7 input, then delete it.
- Last, tear down: `make e2e-down CLUSTER_NAME=<name>`, and remove the files
  Named clusters in `hack/e2e/README.md` says it leaves behind. It deletes the
  cluster: show the user the command and run it only after the user confirms.
  When no one can confirm, tear down only a cluster this run created.

Before `make check`:

- `make lint-shell`, `make test-replay`, and `make verify-recordings` must be
  green, and in `test/e2e` `GOWORK=off go vet ./...` and `gofmt -l .` clean,
  which `make check` does not cover. Then run `make check`; do not skip it.
  It first downloads the pinned tools missing from `bin/` and prints nothing
  for minutes; run it in the background with its output in a log file.
- `make test-replay` prints only `ok`. To see the new fixtures replayed, run
  `GOWORK=off go test -count=1 -v ./replay_tests/... -args -ginkgo.v` in
  `test/e2e` and grep the output for the `kartaName`.
- Commit the new files, fixtures included, before `make check`; `validate`
  needs a clean tree.
- Fixtures carry no SPDX header; do not add one.
