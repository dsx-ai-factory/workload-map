<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

## Description: <br>
Write a Karta definition for a Kubernetes workload type: map a CRD or workload framework (Argo Workflow, Volcano Job, any operator) to its component tree and statuses, verify the mapping against real workload objects, and ship it to a cluster or to the Karta catalog with a recorded e2e flow. <br>

This skill is ready for commercial/non-commercial use. <br>

## Owner
NVIDIA <br>

### License/Terms of Use: <br>
Apache 2.0 <br>
## Use Case: <br>
Platform engineers, operator authors, and Karta contributors use this skill to add support for a Kubernetes workload type to Karta, or to fix or review an existing Karta definition, for their own cluster, a recorded e2e flow, or a catalog contribution. <br>

### Deployment Geography for Use: <br>
Global <br>

## Requirements / Dependencies: <br>
**Requires API Key or External Credential:** [No] <br>

Reading a cluster is optional and uses the user's own kubeconfig. The skill reads with `kubectl get`, and creates a Karta on a cluster only with `kubectl create` after checking that no Karta covers the kind. Tools: `kli` (Homebrew or a release binary), and in a checkout of the repository, Go, `make`, and `jq`. <br>

Do not include secrets in prompts/logs/output; use least-privilege credentials; rotate keys as appropriate. <br>

## Known Risks and Mitigations: <br>
Risk: A definition can map a status wrong, for example report a failed workload as running, which misleads the controllers and dashboards that read it. <br>
Mitigation: The skill validates every definition with `kli validate`, checks it against real workload objects with karta-verify, and recommends a recorded e2e flow for development and production systems; catalog contributions require one. <br>
Risk: Creating or replacing a Karta on a shared cluster changes what other tools see for that workload kind. <br>
Mitigation: The skill checks for an existing Karta first, uses `kubectl create` and never `kubectl apply`, and when a Karta already covers the kind, stops and asks its owner, often the platform that installed it. <br>

## Reference(s): <br>
- [technical-guide.md](references/technical-guide.md) <br>
- [without-checkout.md](references/without-checkout.md) <br>
- [recorded-flow.md](references/recorded-flow.md) <br>
- [ship-checklist.md](references/ship-checklist.md) <br>
- [troubleshooting.md](references/troubleshooting.md) <br>
- [sample-index.md](references/sample-index.md) <br>

## Skill Output: <br>
**Output Type(s):** [Code] <br>
**Output Format:** [Karta definition YAML, with karta-verify output; for a recorded flow, the e2e flow, test manifests, and recording] <br>
**Output Parameters:** [1D] <br>
**Other Properties Related to Output:** [Only reads the user's cluster, except for the final `kubectl create` of the Karta; spec, scale, and suspend paths are kept plain, and the summary states that write paths are unproven.] <br>

## Ethical Considerations: <br>
NVIDIA believes Trustworthy AI is a shared responsibility and we have established policies and practices to enable development for a wide array of AI applications. When downloaded or used in accordance with our terms of service, developers should work with their internal team to ensure this skill meets requirements for the relevant industry and use case and addresses unforeseen product misuse. <br>

(For Release on NVIDIA Platforms Only) <br>
Please report quality, risk, security vulnerabilities or NVIDIA AI Concerns [here](https://app.intigriti.com/programs/nvidia/nvidiavdp/detail). <br>
