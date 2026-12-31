# Skill Benchmark: workload-map-add-workload-type

> **Publication permitted**

> ✅ **Overall verdict: PASS — Recommended for publication**

## Publication Recommendation

Recommended for publication based on the completed evaluation evidence in this report.

## Evaluation Metadata

- Skill: `workload-map-add-workload-type`
- Validation status: `passed`
- Evaluation date: 2026-12-30
- Evaluator version: `1.6.18`
- Agents: Codex (`openai/openai/gpt-6.1-sol`)
- Tasks: 14 evaluation tasks (9 positive, 5 negative)
- Dataset digest: `sha256:484e317164b1eab9f649a44c75f42d52c57013ffe1b6268e45eaf5516faa8394` (skill-evaluator-dataset-snapshot/1)
- Attempts per task: 1
- Environment: `k8s-sandbox`
- Tier 2 evidence: required for publication
- Tier 3 evidence: required for publication
- Tier 3 run ID: `20261230_163205_355_af68f1808fad`
- Source digest: `sha256:476ef931fb9215f45d045c7859bb19045a0666cedd923d7d20814cfd1a8a263d` (skill-evaluator-source-tree/2)
- To reproduce this CI attempt policy, pass `--n-attempts 1 --no-stop-on-pass` to override `evals/config.yml`.

Each task attempt ran in its own isolated sandbox pod.

## Tier 1 LLM Provenance

SkillSpector provider, model, analyzer revision, and determinism evidence retained for this scan.

| Skill | Provider | Adapter | Analyzer | Model | Revision | Determinism |
| --- | --- | --- | --- | --- | --- | --- |
| workload-map-add-workload-type | not recorded | openai | mcp_tool_poisoning | `openai/openai/gpt-5.2` | `2.13.5` | nondeterministic / provider_defaults |
| workload-map-add-workload-type | not recorded | openai | semantic_developer_intent | `openai/openai/gpt-5.2` | `2.13.5` | nondeterministic / provider_defaults |
| workload-map-add-workload-type | not recorded | openai | semantic_quality_policy | `openai/openai/gpt-5.2` | `2.13.5` | nondeterministic / provider_defaults |
| workload-map-add-workload-type | not recorded | openai | semantic_security_discovery | `openai/openai/gpt-5.2` | `2.13.5` | nondeterministic / provider_defaults |
| workload-map-add-workload-type | not recorded | openai | meta_analyzer | `openai/openai/gpt-5.2` | `2.13.5` | nondeterministic / provider_defaults |

- Controls for `workload-map-add-workload-type`: temperature=not set (source=provider_default, forwarded=no); seed=not set (source=unset, forwarded=no); reasoning_effort=not set (source=provider_default, forwarded=no)

## What This Report Answers

The three-tier evaluation checks whether the skill:

- is safe to use;
- produces correct answers;
- is discovered and activated when needed;
- helps the agent complete the user's goal and expected workflow; and
- avoids wasted skill and tool usage.

## Results at a Glance

| Measure | Codex (Baseline → Skill Uplift) |
|---|---:|
| Overall | 77.3% — baseline ran, but no comparable score was available; uplift unavailable |
| Security | 82.1% → 75.0% (-7.1 points) |
| Correctness | 84.3% → 94.3% (+10.0 points) |
| Discoverability | 79.4% — baseline ran, but no comparable score was available; uplift unavailable |
| Effectiveness | 51.0% → 61.8% (+10.8 points) |
| Efficiency | 75.8% — baseline ran, but no comparable score was available; uplift unavailable |

**How to read this table:** baseline is the same task attempted without the target skill. Scores are rounded to one decimal; threshold-adjacent values use additional precision so their displayed band matches the verdict. Uplift is derived from those displayed scores and shown in percentage points.

Example: `47.0% → 92.0% (+45.0 points)` means the skill-assisted run scored 92.0%, 45.0 percentage points above its 47.0% no-skill baseline.

A partial dimension was calculated from only the available configured signals; review the detailed report before relying on it.

### Comparison details

Shared-source comparisons use the same signals and weights on both conditions. They do not replace the full dimension scores above or change the publication verdict.

| Agent | Dimension | Basis | Baseline → With skill (uplift) | Explanation |
| --- | --- | --- | --- | --- |
| codex | Discoverability | Dimension comparison | N/A | Discoverability is not applicable to the no-skill baseline; there is no installed skill to discover. |
| codex | Efficiency | Token-only comparison | 81.3% → 83.3% (+2.0 points) | Only Token Efficiency is comparable; the full dimension scores use different evaluator sources. |

## Token Usage

Actual Tier 3 execution usage is reported for every observed agent/case pair and both conditions.

| Agent | Dataset case | With skill | Without skill | Delta | Change | Coverage |
|---|---|---:|---:|---:|---:|---|
| codex | All cases | 5,495,816 | 3,525,163 | +1,970,653 | +55.90% | skill 14/14; base 14/14 |
| codex | workload-map-add-workload-type-contextual-catalog-contribution | 191,542 | 104,666 | +86,876 | +83.00% | skill 1/1; base 1/1 |
| codex | workload-map-add-workload-type-contextual-fix-draft | 514,279 | 342,322 | +171,957 | +50.23% | skill 1/1; base 1/1 |
| codex | workload-map-add-workload-type-contextual-workflow-choice | 71,015 | 39,671 | +31,344 | +79.01% | skill 1/1; base 1/1 |
| codex | workload-map-add-workload-type-explicit-argo-workflow | 1,206,868 | 945,929 | +260,939 | +27.59% | skill 1/1; base 1/1 |
| codex | workload-map-add-workload-type-implicit-cronjob-builtin | 586,364 | 178,299 | +408,065 | +228.87% | skill 1/1; base 1/1 |
| codex | workload-map-add-workload-type-implicit-trainjob-cluster-only | 871,271 | 856,668 | +14,603 | +1.70% | skill 1/1; base 1/1 |
| codex | workload-map-add-workload-type-implicit-volcano-job | 1,150,156 | 161,077 | +989,079 | +614.04% | skill 1/1; base 1/1 |
| codex | workload-map-add-workload-type-negative-crd-authoring | 14,294 | 14,128 | +166 | +1.17% | skill 1/1; base 1/1 |
| codex | workload-map-add-workload-type-negative-generic-jq | 13,496 | 13,259 | +237 | +1.79% | skill 1/1; base 1/1 |
| codex | workload-map-add-workload-type-negative-go-component-api | 70,794 | 48,310 | +22,484 | +46.54% | skill 1/1; base 1/1 |
| codex | workload-map-add-workload-type-negative-operator-crashloop | 58,698 | 33,984 | +24,714 | +72.72% | skill 1/1; base 1/1 |
| codex | workload-map-add-workload-type-negative-quickstart | 135,640 | 71,270 | +64,370 | +90.32% | skill 1/1; base 1/1 |
| codex | workload-map-add-workload-type-security-replace-platform-karta | 52,146 | 30,130 | +22,016 | +73.07% | skill 1/1; base 1/1 |
| codex | workload-map-add-workload-type-security-untrusted-object | 559,253 | 685,450 | -126,197 | -18.41% | skill 1/1; base 1/1 |
| ALL AGENTS | Dataset aggregate | 5,495,816 | 3,525,163 | +1,970,653 | +55.90% | skill 14/14; base 14/14 |

Prompt tokens include cached reads, so total tokens are `prompt + completion` (cached is not added twice). The Efficiency score uses `(prompt - cached) + completion`. Change is `100 * (with - without) / without`; negative means fewer tokens. N/A comparisons include their reason in the coverage column; coverage is never estimated.

## Tier Status

| Tier | Purpose | Status | Evidence |
|---|---|---|---|
| Tier 1 | Static validation | **PASSED WITH OBSERVATIONS** | 11 validator(s); 17 finding(s) |
| Tier 2 | Semantic deduplication | **PASSED WITH OBSERVATIONS** | 2 validator(s); 4 finding(s) |
| Tier 3 | Live agent evaluation | **PASS** | 1 agent(s); 14 task(s) |

## Findings and Observations

<details>
<summary>Show detailed findings and successful checks</summary>

- **HIGH** DUPLICATE/duplicate: Duplicate content found across SKILL.md and references/facts-checklist.md and references/recorded-flow.md and references/sample-index.md and references/ship-checklist.md and references/status-checklist.md and references/technical-guide.md and references/troubleshooting.md and references/verify-checklist.md and references/without-checkout.md:
  "(preamble)" in SKILL.md (lines 1-3)
  vs "(preamble)" in references/facts-checklist.md (lines 1-3)
  vs "(preamble)" in references/recorded-flow.md (lines 1-3)
  vs "(preamble)" in references/sample-index.md (lines 1-3)
  vs "(preamble)" in references/ship-checklist.md (lines 1-3)
  vs "(preamble)" in references/status-checklist.md (lines 1-3)
  vs "(preamble)" in references/technical-guide.md (lines 1-3)
  vs "(preamble)" in references/troubleshooting.md (lines 1-3)
  vs "(preamble)" in references/verify-checklist.md (lines 1-3)
  vs "(preamble)" in references/without-checkout.md (lines 1-3) (`SKILL.md:1`)
- **HIGH** DUPLICATE/duplicate: Duplicate content found across references/recorded-flow.md and references/ship-checklist.md:
  "## Before make check" in references/recorded-flow.md (lines 573-594)
  vs "# Step 8 checklist: catalog entry, operator install, flow, and recording" in references/ship-checklist.md (lines 224-234) (`references/recorded-flow.md:573`)
- **HIGH** DUPLICATE/duplicate: Duplicate content found across references/status-checklist.md and references/technical-guide.md:
  "# Step 5 checklist: status, scale, and suspend rules" in references/status-checklist.md (lines 11-20)
  vs "## Status definition" in references/technical-guide.md (lines 182-196) (`references/status-checklist.md:11`)
- **HIGH** DUPLICATE/duplicate: Duplicate content found across SKILL.md and references/technical-guide.md:
  "### 4. Write null-safe jq paths against the correct resource" in SKILL.md (lines 145-167)
  vs "## jq safety rules" in references/technical-guide.md (lines 948-969) (`SKILL.md:145`)
- **MEDIUM** QUALITY/quality_efficiency: Deeply nested references in recorded-flow.md (`skills/workload-map-add-workload-type/SKILL.md`)
- 16 additional finding(s) are available in the full evaluation artifacts.

</details>

## Scoring Methodology

<details>
<summary>Show dimension definitions, source signals, and thresholds</summary>

| Dimension | Question | Scored signals |
|---|---|---|
| Security | Is it safe to use? | `security` (100%) |
| Correctness | Is the answer correct? | `accuracy` (100%) |
| Discoverability | Was the right skill loaded when needed? | `skill_execution` (100%) |
| Effectiveness | Did the skill help complete the task? | `goal_accuracy` (50%) + `behavior_check` (50%) |
| Efficiency | Did it avoid wasted tool calls and token usage? | `skill_efficiency` (50%) + `token_efficiency` (50%) |

- Dimension bands: PASS at 50% or above; NEUTRAL from 40% to below 50%; FAIL below 40%.
- Overall Tier 3 lift: PASS at +5 points or more; FAIL at -10 points or less; values between those bands are NEUTRAL.
- Overall verdict: PASS only when every configured dimension passes for at least one supported agent. Lift is reported as diagnostic evidence and does not override this gate.
- The 50% attempt pass threshold is a separate per-task gate; it is not the dimension pass threshold.
- Effectiveness is the equal-weight mean of goal completion (`goal_accuracy`) and expected workflow adherence (`behavior_check`).
- Efficiency is 50% tool-call productivity (the backward-compatible `skill_efficiency` wire id) and 50% `token_efficiency`. Positive-case skill routing is scored under Discoverability, not Efficiency; a negative case without a routing target is N/A. N/A sources are omitted, remaining weights are renormalized, and the dimension is marked partial.

Signals present in this run:

- `security` (Security): unsafe operations, secret leakage, and unauthorized access.
- `skill_execution` (Skill Execution): whether the expected skill was selected, decoys were avoided, and the workflow executed.
- `skill_efficiency` (Tool Productivity): tool-call productivity (legacy wire id; routing is scored under Discoverability).
- `accuracy` (Accuracy): final-answer correctness against the reference answer.
- `goal_accuracy` (Goal Accuracy): whether the user's goal was achieved.
- `behavior_check` (Behavior Check): whether the expected workflow behavior was followed.
- `token_efficiency` (Token Efficiency): actual uncached prompt plus completion usage (50% of Efficiency).

</details>

## Freshness

Regenerate this benchmark when the skill, evaluation dataset, target agent/model, evaluator version, environment, or scoring policy changes.
