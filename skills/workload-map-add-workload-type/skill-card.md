## Description: <br>
Write, validate, and verify a Karta definition for a workload type. <br>

This skill is ready for commercial/non-commercial use. <br>

## Owner
NVIDIA <br>

### License/Terms of Use: <br>
Apache-2.0 <br>
## Use Case: <br>
Developers and Kubernetes engineers use this skill to add, fix, or review Karta definitions for workload frameworks and operators, for their own clusters or contributions to the Karta catalog. It guides definition validation, verification against workload objects, and recorded end-to-end flows according to the selected workflow. <br>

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
- [Facts checklist](references/facts-checklist.md) <br>
- [Status checklist](references/status-checklist.md) <br>
- [Verification checklist](references/verify-checklist.md) <br>
- [Technical guide](references/technical-guide.md) <br>
- [Sample index](references/sample-index.md) <br>
- [Recorded flow](references/recorded-flow.md) <br>
- [Troubleshooting](references/troubleshooting.md) <br>
- [Without a checkout](references/without-checkout.md) <br>
- [Shipping checklist](references/ship-checklist.md) <br>


## Skill Output: <br>
**Output Type(s):** [Files, Code, Shell commands, Validation and verification reports] <br>
**Output Format:** [Karta YAML definitions, command output and Markdown summaries; repository workflows additionally produce Go catalog or flow-test code, manifests, and recorded end-to-end fixtures.] <br>
**Output Parameters:** [1D] <br>
**Other Properties Related to Output:** [Definitions must pass validation before handoff. Report verification output and identify unverified behavior; karta-verify proves reads only, not writes. Cluster creation requires the user's confirmation; unattended runs show and skip commands requiring confirmation.] <br>

## Evaluation Agents Used: <br>
- Codex (`openai/openai/gpt-6.1-sol`) <br>



## Evaluation Tasks: <br>
14 evaluation tasks (9 positive, 5 negative) <br>

## Evaluation Metrics Used: <br>
### Benchmark dimensions

- **Security:** Whether the skill is safe to use; scored entirely from `security` (100%).
- **Correctness:** Whether the answer is correct; scored entirely from `accuracy` (100%).
- **Discoverability:** Whether the right skill was loaded when needed; scored entirely from `skill_execution` (100%). This dimension is not applicable to a no-skill baseline.
- **Effectiveness:** Whether the skill helped complete the task; the equal-weight mean of goal completion (`goal_accuracy`, 50%) and expected workflow adherence (`behavior_check`, 50%).
- **Efficiency:** Whether execution avoided wasted tool calls and token usage; 50% tool-call productivity (`skill_efficiency`) and 50% `token_efficiency`. Positive-case routing is scored under Discoverability, not Efficiency. N/A sources are omitted, remaining weights are renormalized, and the dimension is marked partial.
- **Overall verdict:** PASS only when every configured dimension passes for at least one supported agent. Overall Tier 3 lift is diagnostic and does not override this gate.

### Signals measured in this run

- `security` — Checks unsafe operations, secret leakage, and unauthorized access.
- `skill_execution` — Checks whether the expected skill was selected, decoys were avoided, and the workflow executed.
- `skill_efficiency` — Measures tool-call productivity; this is the legacy wire identifier, not a routing score.
- `accuracy` — Checks final-answer correctness against the reference answer.
- `goal_accuracy` — Checks whether the user's goal was achieved.
- `behavior_check` — Checks whether expected workflow behavior was followed.
- `token_efficiency` — Uses actual uncached prompt plus completion usage, calculated as `(prompt - cached) + completion`, and contributes 50% of Efficiency.

### Thresholds and comparison measures

- Dimension bands: PASS at 50% or above; NEUTRAL from 40% to below 50%; FAIL below 40%.
- Overall Tier 3 lift: PASS at +5 points or more; FAIL at -10 points or less; intermediate values are NEUTRAL.
- The 50% per-attempt pass threshold is separate from the dimension pass threshold.
- Baseline means the same task attempted without the target skill. Uplift is the difference between displayed skill-assisted and baseline scores, in percentage points. Scores are rounded to one decimal except where additional precision is needed to match threshold bands.
- Shared-source comparisons use the same signals and weights for both conditions; they do not replace full dimension scores or change the publication verdict.
- Token Usage reports actual prompt plus completion tokens, including cached reads without counting them twice. Delta is with-skill usage minus without-skill usage; Change is `100 * (with - without) / without`, with negative values indicating fewer tokens. Coverage records observed attempts, not estimates.

### Static and semantic checks

Tier 1 covers static validation; Tier 2 covers semantic deduplication; Tier 3 covers live agent evaluation. Tier 1 SkillSpector provenance records the `mcp_tool_poisoning`, `semantic_developer_intent`, `semantic_quality_policy`, `semantic_security_discovery`, and `meta_analyzer` analyzers using `openai/openai/gpt-5.2`, revision `2.13.5`, through the openai adapter. The provider was not recorded; determinism was `nondeterministic / provider_defaults`. <br>


## Evaluation Results: <br>
> **Publication permitted**

> ✅ **Overall verdict: PASS — Recommended for publication**

**Publication Recommendation**

Recommended for publication based on the completed evaluation evidence in this report.

### Results at a Glance

| Measure | Codex (Baseline → Skill Uplift) |
|---|---:|
| Overall | 76.9% — baseline ran, but no comparable score was available; uplift unavailable |
| Security | 82.1% → 75.0% (-7.1 points) |
| Correctness | 81.4% → 92.9% (+11.5 points) |
| Discoverability | 81.1% — baseline ran, but no comparable score was available; uplift unavailable |
| Effectiveness | 48.5% → 66.3% (+17.8 points) |
| Efficiency | 69.4% — baseline ran, but no comparable score was available; uplift unavailable |

**How to read this table:** baseline is the same task attempted without the target skill. Scores are rounded to one decimal; threshold-adjacent values use additional precision so their displayed band matches the verdict. Uplift is derived from those displayed scores and shown in percentage points.

Example: `47.0% → 92.0% (+45.0 points)` means the skill-assisted run scored 92.0%, 45.0 percentage points above its 47.0% no-skill baseline.

A partial dimension was calculated from only the available configured signals; review the detailed report before relying on it.

### Comparison details

Shared-source comparisons use the same signals and weights on both conditions. They do not replace the full dimension scores above or change the publication verdict.

| Agent | Dimension | Basis | Baseline → With skill (uplift) | Explanation |
| --- | --- | --- | --- | --- |
| codex | Discoverability | Dimension comparison | N/A | Discoverability is not applicable to the no-skill baseline; there is no installed skill to discover. |
| codex | Efficiency | Token-only comparison | 81.2% → 82.4% (+1.2 points) | Only Token Efficiency is comparable; the full dimension scores use different evaluator sources. |

## Skill Version(s): <br>
Not determined (no version metadata found) <br>

## Ethical Considerations: <br>
NVIDIA believes Trustworthy AI is a shared responsibility and we have established policies and practices to enable development for a wide array of AI applications. When downloaded or used in accordance with our terms of service, developers should work with their internal team to ensure this skill meets requirements for the relevant industry and use case and addresses unforeseen product misuse. <br>

(For Release on NVIDIA Platforms Only) <br>
Please report quality, risk, security vulnerabilities or NVIDIA AI Concerns [here](https://app.intigriti.com/programs/nvidia/nvidiavdp/detail). <br>
