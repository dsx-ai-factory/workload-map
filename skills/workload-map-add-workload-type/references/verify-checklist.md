<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Step 7 checklist: predictions and karta-verify runs

The rules for step 7 of `SKILL.md`: what to predict, which runs to make, and
when a run goes without `--strict`. Every rule below is a requirement, like
the steps in `SKILL.md`. The commands and examples are in karta-verify runs in
`references/technical-guide.md`.

Predictions:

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

Runs:

- Reconcile every mismatch and warning. Decide whether the path or the
  understanding of the CRD is wrong first. Never edit the prediction just to
  pass, and never adjust the checklist; look the symptom up in
  `references/troubleshooting.md`, fix the path, and rerun.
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
