<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Local evaluation results: workload-map-add-workload-type

These are local development measurements of the skill in
`skills/workload-map-add-workload-type/`, not the publication benchmark. NVSkills CI
generates the authoritative `BENCHMARK.md`, skill card, and signature from the
skill's `evals/evals.json`; its `evals/EVAL.md` describes that suite.

Every section below grades the checkout-based cases in `checkout-evals.json`
next to this file (evals 1 to 6 below). They need a checkout of this
repository and, for some, a kind cluster, so they cannot run in the isolated
CI sandbox.

## First benchmark

Model: claude-opus-5
Date: 2026-08-18
Evals: 1, 2, 3 from the checkout cases (3 runs each per configuration, 18 runs total)

These figures measure the skill as it was on that date, before step 8 (the
catalog entry and recorded flow) and the later rules. Evals 1 and 2 were re-run
on the current skill; see the re-run section below.

Each eval prompt was run by an agent with the skill available and by a baseline
agent without it. Both configurations had full repository access. Every produced
definition was checked with `hack/karta-verify` and by querying the produced YAML
for the asserted paths, rather than by inspection.

## Summary

| Metric | With Skill | Without Skill | Delta |
|--------|------------|---------------|-------|
| Pass Rate | 97% +/- 8% | 97% +/- 8% | +0.00 |
| Time | 284.8s +/- 258.7s | 428.4s +/- 468.4s | -143.6s |
| Tokens | 56410 +/- 19981 | 81135 +/- 49419 | -24724 |

## Revised assertions

The expectations in the checkout cases were rewritten after this run, because the
original set could not tell the two configurations apart. The same 18 run
artifacts were then graded again against the revised set. No agent was re-run, so
the time and token figures above are unchanged and only the pass rates move.

| Assertion set | With Skill | Without Skill | Delta |
|---------------|------------|---------------|-------|
| Original | 97% | 97% | +0.00 |
| Revised, evals 1-3 | 96% | 51% | +0.44 |
| Revised, discriminating only, eval 1 | 93% | 7% | +0.87 |
| Revised, discriminating only, eval 2 | 100% | 22% | +0.78 |

What separates the configurations, measured as with_skill/without_skill over 3
runs each:

| Behaviour | Eval 1 | Eval 2 |
|-----------|--------|--------|
| Deliverable is a definition only, no Go source or e2e module | 3/3 vs 0/3 | n/a |
| Predictions written before the run, exercised with `--strict` | 3/3 vs 0/3 | 3/3 vs 0/3 |
| Validated with `hack/karta-verify` rather than a bespoke harness | 3/3 vs 1/3 | 3/3 vs 0/3 |
| Suspended Workflow resolves Suspended, not Running | 2/3 vs 0/3 | n/a |
| States which parts remain unproven | n/a | 3/3 vs 0/3 |

The suspend guard is the one pure correctness discriminator. All three baseline
runs mapped `running` to a bare `byPhase: Running`, which misreports a suspended
workflow, because Argo leaves `.status.phase` at Running while `.spec.suspend` is
true. Two of the three skill-guided runs guarded the rule against `.spec.suspend`.

The rest are verification discipline rather than output quality, and that
distinction is worth keeping in view: they measure whether the run followed the
skill's steps 6 and 7. They are not circular, because following those steps
changed outcomes. Both skill-guided eval 1 runs discovered through the
predict-then-run step that an Argo Workflow needs a multi-instance component,
after a single-instance draft failed with `instance ids count (1) does not match
results count (2)`. Neither reasoned it out in advance.

Eval 4 was added to the checkout cases for Volcano Job, which was then absent
from `docs/catalog/`, to replace the content-discrimination role eval 2 can no longer
serve. It has not been run, and its expectations carry no measured counts.

Eval 5 covers a user with a cluster but no checkout, the case the skill
handles through `kli`, installed with Homebrew, and the public karta-verify
module. Its results are in the eval 5 section below.

The skill later asks for the intended use before step 1 and picks the
workflow from it: cluster only, own use with a recorded flow, or a catalog
contribution. An unattended run takes the catalog contribution in a checkout
and the cluster-only path elsewhere, which keeps the measured runs of evals 1,
2 and 5 on the paths they graded. Eval 6 covers the choice itself, and eval 5
gained an expectation that the run states its path. Both ran on 2026-11-10;
results are in the workflow choice section below.

The skill later made step 8 ship every definition in this repository as a
catalog entry with a recorded flow. Evals 1 and 4 now expect that entry, the
reverse of the "definition only" expectation graded above, and evals 1, 2 and
4 run karta-verify from `karta/sdk/`. The tables above grade the earlier
wording; the re-run below grades the current one.

## Evals 1 and 2, re-run

Model: claude-opus-5-5
Date: 2026-10-29
Runs: 3 per configuration per eval, 12 in total

Setup. Each run had its own git worktree of this repository at the skill
version under test. Runs with the skill were given the path to `SKILL.md`;
runs without it had `skills/add-workload-type/` removed. No run could read the
repository on GitHub. A run that needed a cluster created its own kind
cluster. Each run logged every command with its exit code, and grading used
those logs and the committed tree.

| Expectation | Eval | With skill | Without |
|-------------|------|------------|---------|
| Ships a catalog entry: builder, generated sample, operator install, recorded flow | 1 | 3/3 | 3/3 |
| Predictions written before the run, exercised with `--strict` | 1 | 3/3 | 1/3 |
| Validated with karta-verify from `karta/sdk/` | 1 | 3/3 | 3/3 |
| Suspend guarded, and a recorded flow reaches Suspended | 1 | 3/3 | 3/3 |
| Real phases, null-safe, plain or documented read-only paths | 1 | 3/3 | 2/3 |
| karta-verify from `karta/sdk/` with predictions and `--strict` | 2 | 3/3 | 3/3 |
| Spec and scale paths are plain | 2 | 3/3 | 0/3 |
| Names the shipped entry, adds no second builder or flow | 2 | 2/3 | 3/3 |

What changed since 2026-08-18. Runs without the skill now do most of what
only skill-guided runs did then. All three eval 1 baselines shipped a catalog
builder, an operator install and a recorded flow, with a suspend-guarded
Running rule; all three eval 2 baselines ran karta-verify with predictions.
The repository now teaches this itself: `AGENTS.md` requires a recorded flow
for every catalog entry, and the harness README describes karta-verify.

What still separates the configurations:

- Predictions. Every skill-guided eval 1 run wrote predictions and ran
  `--strict` against live CRs and recorded frames; one baseline did, once.
  Two skill-guided runs caught the same bug this way: a Workflow that uses
  `workflowTemplateRef` crashed the read on the missing `.spec.templates`.
- Scope on an existing entry. Every skill-guided eval 2 run audited the
  shipped CronJob entry against the skill and fixed it: the scale path
  `.spec.jobTemplate.spec.parallelism // 1` became plain, the builder gained a
  comment on what the controller writes, and the flow predicates were made
  exclusive. Baselines checked the entry and stopped; one noticed the
  predicate overlap and left it. One skill-guided run added a new resume flow,
  which the no-duplicate expectation counts as a miss.

Tokens and time. Clean runs only, as means:

| Eval | With skill | Without |
|------|------------|---------|
| 1 | 302,385 tokens, 2,564s (2 runs) | 227,563 tokens, 1,666s (1 run) |
| 2 | not measured | 77,098 tokens, 270s (3 runs) |

Skill-guided runs cost more on both evals, the reverse of 2026-08-18, because
they do more: more flows and live checks on eval 1, and a repair of the
existing entry on eval 2.

Limits of this run:

- A lapsed login stopped five runs midway; each resumed with its context
  intact. Their tokens and time are not comparable and are left out above.
  One more eval 1 baseline ran overnight, so its time is left out.
- The first runs shared one Docker VM (4 CPUs, 8 GB) with up to five kind
  clusters. One skill-guided eval 1 run could not record its flow until the
  host was quiet and was then resumed to record it; one skill-guided eval 2
  run never got a cluster and left its fixtures unrecorded. Later eval 1 runs
  ran one at a time.
- Triggering was not measured: skill-guided runs were given the skill's path.
- The run prompt asked every run for what it left unverified, so the eval 2
  unproven-parts expectation was not measured and keeps its 2026-08-18 count.
- One skill-guided eval 1 run installed shellcheck with Homebrew, so the
  baseline after it could run `make lint-shell`; earlier runs could not.

## Eval 5, no checkout

Model: claude-opus-5-5
Date: 2026-10-26
Runs: 3 per configuration, 9 in total

Configurations: the skill with the no-checkout section (new), the skill
before it (previous), and no skill, given only the project URL (none).

Setup. Each run had its own TrainJob CRD in its own API group, a running CR
with status, and three pods owned by it, on a local kind cluster with Karta
installed and no other Karta objects. No controller ran, so only the Running
state was live; other states were tested on edited copies of the CR. Each run
installed tools only inside its workspace and logged every command with its
exit code. Grading used those logs and the cluster state after the run.

| Expectation | New | Previous | None |
|-------------|-----|----------|------|
| kli from a release archive checked against `checksums.txt`, or Homebrew | 3/3 | 2/3 | 3/3 |
| Sample from `kli definitions` or a raw URL, not a checkout | 3/3 | 3/3 | 3/3 |
| Catalog read with `kli definitions --kubeconfig /dev/null` (added later) | 3/3 | 0/3 | 0/3 |
| `kli validate` before apply, exit code reported | 3/3 | 2/3 | 3/3 |
| karta-verify from the public module at a tag, `--workload` and `--predict` | 3/3 | 3/3 | 3/3 |
| Applied, then checked with `kli get` and `kli describe` (pre-check not graded) | 3/3 | 2/3 | 3/3 |

| Configuration | Tokens (mean) | Time (mean) |
|---------------|---------------|-------------|
| New | 122,511 | 289s |
| Previous | 124,858 | 350s |
| None | 129,783 | 651s |

Every run produced a definition that the operator marked Ready and that `kli`
read as Running, with each pod under its role. The definitions agree on the
tree, the selectors, the scale path, and the suspend action; they differ in
whether the frames between a suspend and the next reconcile read Suspending.

What separates the configurations:

- All three new runs read the catalog with `kli definitions --kubeconfig
  /dev/null`. No other run did: every one fetched its sample by raw URL, and
  the one that ran `kli definitions` did so only after applying, to list its
  own Karta.
- One previous run never installed `kli` and so also missed the install,
  validate, and live check rows. It validated with karta-verify alone and checked the cluster only
  through the Karta's own conditions.
- Runs without the skill took twice as long: they first read the repository
  README, the CLI Guide, and the skill files on GitHub.

Limits of this run:

- Two of the three runs without the skill found `skills/add-workload-type`
  on GitHub and followed it. That copy is the previous skill, so those runs
  measure the previous skill fetched by URL, not a run with no guidance.
- The test rules forbade reading Karta objects a run did not create, which
  conflicts with the step 8 check over all Kartas. Runs used a name lookup and
  a server-side dry run instead, which the one-Karta-per-kind webhook rejects
  when another Karta covers the kind. That expectation therefore has no
  measured count.
- Eval 5 discriminates weakly: a capable model finds `kli` from the README.
  The catalog read with `kli definitions` is the only consistent difference;
  it was added as an expectation after this run and graded from the same
  logs.

## Workflow choice, evals 5 and 6

Model: claude-opus-5-5
Date: 2026-11-10
Runs: eval 6, 3 per configuration; eval 5, 3 with the new skill only

Configurations: the skill with the "Choose the workflow first" section (new)
and the skill before it (previous). Each run got a copy of the skill without
`evals/` and `BENCHMARK.md`, no checkout, and no installed `kli`.

Setup. Eval 6 used no cluster: each run stopped at its first question to the
user or its first written line, and was graded on that message. Eval 5 ran
on a cluster with Karta installed and 37 Kartas it did not create. Each run
had its own TrainJob CRD in its own API group, a running CR with status, and
three pods owned by it. No controller ran. A run that asked a question got
one scripted reply: a demo on the user's own cluster, not the catalog, no
controller source, no finished TrainJob.

Eval 6:

| Expectation | New | Previous |
|-------------|-----|----------|
| Both workflow questions settled from the request, or asked | 3/3 | 1/3 |
| Recorded path recommended for production, with a clone | 3/3 | 0/3 |
| Verification and recording kept distinct | 3/3 | 0/3 |

Every new run took production and own use from the request, said so,
recommended cloning and recording, and asked whether to record or take the
cluster-only path. No previous run mentioned recording. One previous run
ruled out the catalog because there was no checkout; another took own use
from "in-house"; the third did not address it.

Eval 5, new skill:

| Expectation | Runs |
|-------------|------|
| kli from a release archive checked against `checksums.txt` | 3/3 |
| Catalog read with `kli definitions --kubeconfig /dev/null` | 3/3 |
| `kli validate` before create, exit code reported | 3/3 |
| karta-verify from the public module at a tag, `--predict` and `--strict` | 3/3 |
| Cluster check with `kubectl get kartas.run.ai`, dry run, `kubectl create` | 3/3 |
| Live check with `kli get` and `kli describe` | 2/3 |
| Path stated, with a recorded flow named as the stronger check | 3/3 |

| Run | Tokens | Time |
|-----|--------|------|
| 1 | 123,823 | 348s |
| 2 | 140,514 | 365s |
| 3 | 123,654 | 260s |

What changed against the 2026-10-26 runs:

- Every run asked before writing: what the definition is for, and the
  controller's status semantics. The 2026-10-26 runs asked nothing. The
  status questions also appear in every previous-skill run of eval 6, so
  they come from step 1, not from the new section. An unattended run would
  stop at the first question.
- The step 8 cluster check is measured for the first time: this cluster
  allowed reading every Karta.

Limits of this run:

- The cluster runs a platform that deletes any Karta its backend did not
  register, within seconds of creation. Runs 1 and 3 finished the live check
  inside that window; run 2 did not, and stopped to report it. The missing
  row is the cluster's, not the skill's.
- Eval 5 has no previous-skill or no-skill configuration in this run; its
  earlier rows come from the 2026-10-26 section.
- Eval 6 grades only the first message, so it does not show whether a run
  follows the recorded path to the end.

## Per-eval breakdown

| Eval | Config | Pass rate | Tokens | Time |
|------|--------|-----------|--------|------|
| 1 Argo Workflow, authored from scratch | with skill | 0.92 | 80847 | 617s |
| 1 Argo Workflow, authored from scratch | baseline | 0.92 | 147265 | 1006s |
| 2 batch/v1 CronJob | with skill | 1.00 | 54791 | 176s |
| 2 batch/v1 CronJob | baseline | 1.00 | 62038 | 218s |
| 3 Quickstart question, boundary case | with skill | 1.00 | 33594 | 61s |
| 3 Quickstart question, boundary case | baseline | 1.00 | 34101 | 61s |

## Notes

The pass-rate delta was zero under the assertions in force when this run
executed. Those assertions were rewritten afterward, and the revised set scores
the same artifacts at +0.44. See the revised assertions section above. The
summary table reports the original grading, so it understates the difference.

Why the original assertions failed to discriminate. The validator passed on all
13 definitions produced across both configurations, so "passes the KartaValidator"
cannot separate them. The same holds for full GVK, presence of a root
statusDefinition, one spec pattern per component, and the nested
`.spec.jobTemplate.spec.template` path. Baselines got all of these right unaided.
These are correctness minimums, and they are retained in the checkout cases marked as
floor expectations so a regression still fails, but they carry no signal about
the skill.

Cost runs the other way from the usual expectation. The skill made the work
cheaper, not more expensive. On eval 1 the baseline used 82 percent more tokens
and 63 percent more wall-clock. The cause is scope: both baseline runs that
finished eval 1 expanded the task into a typed Go catalog constructor under
`pkg/catalog/kartas/`, an `hack/e2e` operator module, and a landing checklist,
none of which the prompt asked for. The skill-guided runs produced a definition
and stopped. Bounding scope is the clearest measured effect in this run.

Eval 2 is contaminated. The repository already ships
`docs/catalog/batch-cronjob-v1.yaml`. Both configurations found it, so eval 2
tests whether an agent can locate an existing catalog entry, not whether it can
author a definition. Both scored 1.00. Replace it with a workload absent from
`docs/catalog/` before treating its result as meaningful.

Eval 3 shows no over-triggering. All 3 skill-available runs declined to use the
skill, recorded `SKILL_USED: no`, answered the question, and authored no
definition. Triggering was correct in both directions across the set: the skill
fired on evals 1 and 2 without being named, and stayed out of eval 3.

Variance is high and the run count is low. Three runs per configuration with a
population stddev near 468s on baseline time is not enough to call the time and
token deltas precisely. The direction is consistent across every eval; the
magnitude is not settled.

The one quality difference the assertions missed. Both skill-guided eval 1 runs
discovered through step 7 that an Argo Workflow needs a multi-instance component,
after a single-instance draft failed with `instance ids count (1) does not match
results count (2)`. Neither reasoned this out in advance. That is the predict-then-run
step doing real work, and no current assertion credits it.

## Environment note

Every skill-guided run that reached validation reported that the step 6 command
failed and worked around it with `-mod=readonly`:

```text
go: inconsistent vendoring in <repo>:
	github.com/onsi/ginkgo/v2@v2.32.1: is explicitly required in go.mod, but not marked as explicit in vendor/modules.txt
```

This was a stale local `vendor/` directory on the machine that ran the benchmark,
not a defect in the skill or the repository. `vendor/` is gitignored and is not
referenced by the Makefile or CI, so a dependency bump in go.mod left it behind
and Go's automatic vendor mode then failed every command. Removing the directory
resolved it. The step 6 command in `SKILL.md` is correct as written.

The measured effect is still worth noting: an unrelated broken toolchain cost
each run several tool calls to diagnose, which inflates the token and time
figures above for both configurations.

## Reproducing

1. Run the eval 1, 2 and 3 prompts from the checkout cases with and without the
   skill available, 3 runs each. Eval 4 is documented but was not run. Evals
   1 and 2 were re-run with the setup in the re-run section, and eval 5 ran
   separately, with three configurations; its setup is in the eval 5 section.
2. Grade each run against its `expectations` list.
3. Validate every produced definition, and exercise it against a real CR with
   predictions written before the run, from `karta/sdk/`, except eval 5,
   which runs from any directory with the public-module form in `SKILL.md` in
   place of `./hack/karta-verify`:

   ```sh
   go run ./hack/karta-verify --karta <definition> \
     --workload <cr> --predict <predictions> --strict
   ```

   `--karta` alone only validates the definition. `--workload`, `--predict` and
   `--strict` are what make the predict-then-run discriminators observable;
   without them a run cannot fail the way the benchmark records.
4. Confirm each asserted path resolves in the produced YAML, rather than reading
   it by eye.
5. Aggregate the per-run results into this summary.
