<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

## Description: <br>
Write a Karta definition for a Kubernetes workload type. The skill maps a CRD or workload framework (Argo Workflow, Volcano Job, any operator) to its component tree and statuses. It verifies the mapping against real workload objects when they exist. It ships the definition to a cluster, or to the Karta catalog with a recorded e2e flow. <br>

This skill is ready for commercial/non-commercial use. <br>

## Owner
NVIDIA <br>

### License/Terms of Use: <br>
Apache 2.0 <br>
## Use Case: <br>
Platform engineers, operator authors, and Karta contributors use this skill to add support for a Kubernetes workload type to Karta. They also use it to fix or review an existing Karta definition. The target is their own cluster, a recorded e2e flow, or a catalog contribution. <br>

### Deployment Geography for Use: <br>
Global <br>

## Requirements / Dependencies: <br>
**Requires API Key or External Credential:** [No] <br>

Reading a cluster is optional and uses the user's own kubeconfig. A catalog contribution instead needs a real CR from the local kind cluster that `make e2e-up` creates. The skill reads with `kubectl get`. It creates a new Karta only with `kubectl create`, after checking that no Karta covers the kind and after the user confirms. Later edits to the user's own Karta use `kubectl apply`. Tools: `kli` (Homebrew or a release binary). In a checkout of the repository, also Go, `make`, and `jq`. For a catalog contribution, also Docker, `kind`, and `helm`. <br>

Do not include secrets in prompts/logs/output; use least-privilege credentials; rotate keys as appropriate. <br>

## Known Risks and Mitigations: <br>
Risk: A definition can map a status wrong, for example report a failed workload as running, which misleads the controllers and dashboards that read it. <br>
Mitigation: The skill validates every definition with `kli validate`. It checks a definition against real workload objects with karta-verify when a real CR exists, and says in its summary when no such check ran. It recommends a recorded e2e flow for development and production systems; catalog contributions require one. <br>
Risk: Creating or replacing a Karta on a shared cluster changes what other tools see for that workload kind. <br>
Mitigation: The skill checks for an existing Karta first. It uses `kubectl create` for a new Karta, after the user confirms, and `kubectl apply` only for later edits to the user's own Karta. When a Karta already covers the kind, it stops and asks that Karta's owner, often the platform that installed it. <br>

## Reference(s): <br>
- [technical-guide.md](references/technical-guide.md) <br>
- [without-checkout.md](references/without-checkout.md) <br>
- [recorded-flow.md](references/recorded-flow.md) <br>
- [ship-checklist.md](references/ship-checklist.md) <br>
- [troubleshooting.md](references/troubleshooting.md) <br>
- [sample-index.md](references/sample-index.md) <br>

## Skill Output: <br>
**Output Type(s):** [Code] <br>
**Output Format:** [Karta definition YAML, with karta-verify output when that check runs; for a recorded flow, the e2e flow, test manifests, and recording] <br>
**Output Parameters:** [1D] <br>
**Other Properties Related to Output:** [Reads the user's cluster. Its only writes there are the `kubectl create` of a new Karta and `kubectl apply` for later edits to the user's own Karta, each after the user confirms. Spec, scale, and suspend paths are kept plain, and the summary states that write paths are unproven.] <br>

## Ethical Considerations: <br>
NVIDIA believes Trustworthy AI is a shared responsibility and we have established policies and practices to enable development for a wide array of AI applications. When downloaded or used in accordance with our terms of service, developers should work with their internal team to ensure this skill meets requirements for the relevant industry and use case and addresses unforeseen product misuse. <br>

(For Release on NVIDIA Platforms Only) <br>
Please report quality, risk, security vulnerabilities or NVIDIA AI Concerns [here](https://app.intigriti.com/programs/nvidia/nvidiavdp/detail). <br>
