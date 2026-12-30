<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Step 1 checklist: sources and target facts

The rules for step 1 of `SKILL.md`: where to read the target facts and what
to establish before writing anything. Every rule below is a requirement, like
the steps in `SKILL.md`. The why and the commands are in Reading the operator
source in `references/recorded-flow.md`.

Sources:

- Offline: the release manifest or chart CRDs, the API types (`pkg/apis/`,
  `api/`), and the controller code that writes status. Grep it for the
  condition type constants and phase setters (`markRunning`, `markCompleted`,
  `SetPhase`). When the phase is computed from several inputs, grep for the
  function that returns it (`func Calculate.*Phase`) and copy its order of
  checks into the mapping comments.
- Confirm condition and label names in a shallow clone at the pinned tag
  (`git clone --depth 1 --branch <tag> <repo-url>`), not from documentation alone. The
  controller code that assigns the phase or conditions is the source of truth
  for step 5, not the CRD enum.
- Inspect the local clone's release workflow or guide to identify the tag
  repository, namespace, channel, and installed artifact. Pin the newest
  eligible release whose Kubernetes and API requirements fit the suite; a
  newer tag alone does not establish support or compatibility. It becomes
  `<NAME>_VERSION` in step 8. A Helm-installed operator pins the chart version:
  check that its `appVersion` is the tag the source was read at, and note any
  difference next to the pin. Explain non-obvious release rules in the
  operator's `check-updates.sh`, linking to the inspected upstream commit.
- An operator already in `hack/e2e/global.env`: read the source at that tag and
  leave the pin alone. A bump re-records every flow of that operator.
- A Kubernetes builtin (apps, batch, core): do not clone kubernetes/kubernetes.
  Read the status type from the `k8s.io/api` module cache, and the controller
  with its `util/` counter helpers at the `KIND_NODE_IMAGE` version in
  `hack/e2e/global.env` (commands: Kubernetes builtins in
  `references/recorded-flow.md`). Grep it for `Status.Conditions` before mapping
  any condition.

Proceed without a CR if there is none. For a catalog definition, take the CR
from the step 8 cluster. First point the shell at that cluster (Named
clusters in `hack/e2e/README.md`). Show the user
`make e2e-up CLUSTER_NAME=<name> WORKLOADS=<operator>` (`WORKLOADS=none` for
a Kubernetes builtin) and run it only after the user confirms. It creates a
local kind cluster and installs the operator from its `hack/e2e/` install
(step 8 writes it for a new operator). The confirmation covers the
`kubectl apply` and `kubectl delete` commands on that cluster; before each,
check that `kubectl config current-context` names that kind cluster, never a
shared or production one. Then `kubectl apply` a running manifest, save the
CR (`-o yaml`) and one pod (`-o json`), and delete it before recording.

Establish:

- The full GVK. All three parts are required; only core `Pod` may omit the
  group.
- The real statuses: exact condition types with their status and reason
  values, or the phase strings, as the controller sets them. Never invent one.
  Drop a condition named elsewhere that the controller never sets (a `Running`
  condition on a CRD that only writes `Complete` and `Failed`). Derive that
  state from fields the controller writes; say so in the builder comment and
  the summary.
- The spec values a rule branches on, from the validating webhook as well as
  the types. A value the webhook rejects (CloneSet `OnDelete`) or the API lacks
  gets no rule and no flow; name it in the summary.
- Where the pod template lives, and one role or several. Take the role list
  from the controller loop that walks the roles, not the documentation. It
  includes deprecated aliases, whose pods need a component too.
- How replicas are expressed, if at all.
