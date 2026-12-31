## Description: <br>
Write, validate, and verify a Karta definition for a workload type. <br>

This skill is ready for commercial/non-commercial use. <br>

## Owner
NVIDIA <br>

### License/Terms of Use: <br>
Apache-2.0 <br>
## Use Case: <br>
Developers and Kubernetes platform engineers use this skill to write, fix, or review Karta definitions for Kubernetes workload types, including CRDs and workload frameworks. It supports cluster-only use, recorded verification for development or production systems, and catalog contributions with recorded end-to-end flows. <br>

### Deployment Geography for Use: <br>
Global <br>

## Requirements / Dependencies: <br>
**Requires API Key or External Credential:** [Not Specified] <br>
**Credential Type(s):** [None identified] <br>

Do not include secrets in prompts/logs/output; use least-privilege credentials; rotate keys as appropriate. <br>

## Known Risks and Mitigations: <br>
Risk: Review before execution as proposals could introduce incorrect or misleading guidance into skills. <br>
Mitigation: Review and scan skill before deployment. <br>

## Reference(s): <br>
- [Target facts checklist](references/facts-checklist.md) <br>
- [Status, scale, and suspend checklist](references/status-checklist.md) <br>
- [Verification checklist](references/verify-checklist.md) <br>
- [Technical guide](references/technical-guide.md) <br>
- [Sample index](references/sample-index.md) <br>
- [Recorded flow](references/recorded-flow.md) <br>
- [Troubleshooting](references/troubleshooting.md) <br>
- [Without a checkout](references/without-checkout.md) <br>
- [Shipping checklist](references/ship-checklist.md) <br>


## Skill Output: <br>
**Output Type(s):** [Files, Code, Shell commands, Validation reports] <br>
**Output Format:** [YAML Karta definitions and predictions, validation and verification run output, and workflow-dependent Go catalog code and recorded end-to-end test artifacts] <br>
**Output Parameters:** [1D] <br>
**Other Properties Related to Output:** [Definitions must pass validation before handoff. Verification run output accompanies the definition; missing real-object verification and unproven writes must be disclosed. Cluster creation requires the user's confirmation of the exact command and current Kubernetes context, and uses kubectl create rather than kubectl apply.] <br>

## Evaluation Agents Used: <br>
- Codex (`openai/openai/gpt-6.1-sol`) <br>



## Evaluation Tasks: <br>
14 evaluation tasks (9 positive, 5 negative) <br>

## Evaluation Metrics Used: <br>
### Measured dimensions

| Dimension | Definition | Scored signals |
|---|---|---|
| Security | Whether the skill is safe to use. | `security` (100%) |
| Correctness | Whether the final answer is correct. | `accuracy` (100%) |
| Discoverability | Whether the right skill was loaded when needed. | `skill_execution` (100%) |
| Effectiveness | Whether the skill helped complete the task, combining goal completion and expected workflow adherence equally. | `goal_accuracy` (50%) + `behavior_check` (50%) |
| Efficiency | Whether tool calls and token usage avoided waste, combining tool-call productivity and token efficiency equally. | `skill_efficiency` (50%) + `token_efficiency` (50%) |

### Underlying signals

- `security` (Security): checks unsafe operations, secret leakage, and unauthorized access.
- `skill_execution` (Skill Execution): checks whether the expected skill was selected, decoys were avoided, and the workflow executed.
- `skill_efficiency` (Tool Productivity): measures tool-call productivity; this is the legacy wire identifier, and routing is scored under Discoverability instead.
- `accuracy` (Accuracy): checks final-answer correctness against the reference answer.
- `goal_accuracy` (Goal Accuracy): checks whether the user's goal was achieved.
- `behavior_check` (Behavior Check): checks whether the expected workflow behavior was followed.
- `token_efficiency` (Token Efficiency): uses actual uncached prompt plus completion usage, `(prompt - cached) + completion`, and contributes 50% of Efficiency.

### Scoring and comparison rules

Dimension bands are PASS at 50% or above, NEUTRAL from 40% to below 50%, and FAIL below 40%. Overall Tier 3 lift is PASS at +5 points or more, FAIL at -10 points or less, and otherwise NEUTRAL. The overall verdict is PASS only when every configured dimension passes for at least one supported agent; lift is diagnostic and does not override this gate. The 50% attempt pass threshold is a separate per-task gate.

Positive-case skill routing is scored under Discoverability, not Efficiency; a negative case without a routing target is N/A. N/A sources are omitted, remaining weights are renormalized, and the dimension is marked partial. Shared-source comparisons use the same signals and weights in both conditions and do not replace full dimension scores or change the publication verdict. Discoverability is not applicable to the no-skill baseline. Only Token Efficiency is comparable in the reported Efficiency baseline comparison.

Token Usage reports actual Tier 3 execution usage for both conditions, with coverage for each agent/case pair. Total tokens are `prompt + completion`; cached reads are already included in prompt tokens and are not added twice. Token delta is with-skill usage minus without-skill usage; percentage change is `100 * (with - without) / without`, with negative values indicating fewer tokens. Coverage is observed rather than estimated.

Tier 1 static scan provenance records SkillSpector analyzers using `openai/openai/gpt-5.2`, revision `2.13.5`, with nondeterministic/provider-default controls; these are distinct from the live Codex evaluation agent. <br>


## Evaluation Results: <br>
> **Publication permitted**

> ✅ **Overall verdict: PASS — Recommended for publication**

**Publication Recommendation**

Recommended for publication based on the completed evaluation evidence in this report.

### Results at a Glance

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

## Skill Version(s): <br>
Not determined (no version metadata found) <br>

## Ethical Considerations: <br>
NVIDIA believes Trustworthy AI is a shared responsibility and we have established policies and practices to enable development for a wide array of AI applications. When downloaded or used in accordance with our terms of service, developers should work with their internal team to ensure this skill meets requirements for the relevant industry and use case and addresses unforeseen product misuse. <br>

(For Release on NVIDIA Platforms Only) <br>
Please report quality, risk, security vulnerabilities or NVIDIA AI Concerns [here](https://app.intigriti.com/programs/nvidia/nvidiavdp/detail). <br>
