---
name: workload-map-add-workload-type
description: >-
  Write, validate, and verify a Karta definition for a workload type. Use when
  adding or supporting a Kubernetes CRD or workload framework in Karta (Argo
  Workflow, Volcano Job, any operator), or writing, fixing, or reviewing a
  Karta definition, for a cluster, a recorded e2e flow, or the catalog. It
  reads the CRD, live objects (read-only kubectl), and the operator source;
  installs kli; checks the definition with kli validate and karta-verify;
  creates the Karta on a cluster after the user confirms; and, in a
  repository checkout, records an e2e flow on a local kind cluster with make
  targets and Go flow tests. Not for calling the Karta Go API from a
  controller.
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

- `references/facts-checklist.md` - step 1 sources and facts to establish.
- `references/status-checklist.md` - step 5 status, scale, and suspend rules.
- `references/verify-checklist.md` - step 7 predictions and runs.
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
  covers the kind, then use `kubectl create`, never `kubectl apply`. Show the
  user the exact command and the `kubectl config current-context` output, and
  run it only after the user confirms.
- With no one to confirm (an unattended run), show each command that needs a
  confirmation, say it did not run, and skip it.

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

Before gathering, read `references/facts-checklist.md` and follow every rule
in it: the offline sources, the pinned tag, Kubernetes builtins, a CR from the
step 8 cluster, and the facts to establish. In brief:

- Read the controller code that writes status at the pinned tag, not the
  documentation alone. It is the source of truth for step 5, not the CRD
  enum.
- Establish the full GVK, the exact condition types or phases the controller
  sets (never invent one), where the pod template lives, the roles, and how
  replicas are expressed.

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

Before writing any rule, read `references/status-checklist.md` and follow
every rule in it. In brief:

- Map only the statuses the controller writes. Rules under one status are
  OR'd; one matcher setting several kinds ANDs them. A `byConditions` entry
  sets all four `*FieldName` fields.
- One status per frame: guard every pair that should be exclusive on a field
  the controller changes between them. `Undefined` is only for frames before
  the controller's first status write.
- `Failed` is a state the controller does not leave without a spec change; a
  fault that clears without one is `Degraded`. Never map
  `ProgressDeadlineExceeded` to `Failed`.
- Only `Suspending` and `Resuming` are in-flight. Map any other transition
  phase to the status it ends in.
- No count in the spec: no `scaleDefinition`. Never write `replicasPath: 1`.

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

Before predicting, read `references/verify-checklist.md` and follow every rule
in it. Predict before running, from the CR's own numbers, never from an
existing definition, and never edit a prediction just to pass.

- Run from `karta/sdk/` with absolute paths:

  ```bash
  go run ./hack/karta-verify --karta <definition.yaml> \
    --workload <real-cr.yaml> --predict <predictions.yaml> --strict
  ```

  With no checkout, run from any directory with the public module form
  (`references/without-checkout.md`) in place of `./hack/karta-verify`, with
  the same flags.

- Done means exit 0, with `--strict` unless a case in
  `references/verify-checklist.md` runs without it.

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
