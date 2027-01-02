<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Dependency Updates

Renovate keeps dependencies current through `.github/workflows/renovate.yaml`.
The workflow runs weekly, with an additional quarterly run for routine major upgrades.
A maintainer can start it from the Actions tab
(Run workflow), optionally at `debug` log level. The update policy lives in
`renovate.json`.

## What it updates

- Go modules in every `go.mod`, including `karta/sdk`, `cli`, `operator`,
  `test/e2e`, `hack/*` and `docs/tutorials`. Renovate tidies each updated module.
  The license target then tidies every module, including local consumers.
  Renovate also regenerates SDK code, CRDs, SDK and exporter mocks, catalog files, and licenses
  in the same commit. Indirect dependencies receive independent updates only
  for security fixes. Updates to direct dependencies can still raise indirect
  versions through `go mod tidy`.
  For major updates, Renovate also attempts to migrate Go import paths.
  API and behavior changes still need review.
- Kubernetes libraries (`k8s.io/**` and `sigs.k8s.io/**`) as one PR.
  The workflow reads the `client-go` minor from the latest stable
  `controller-runtime` release. It limits routine updates for the Kubernetes API,
  API extensions, API machinery, CLI runtime, and client-go modules to that minor or earlier.
  If the lookup fails, the release is less than two days old, or it requires a newer
  Go minor than the operator uses, Renovate keeps those modules on their current minor.
  Security alerts bypass this limit.
  Renovate skips kustomize, kube-openapi and structured-merge-diff. Their new
  releases often require the next Kubernetes minor before it is stable.
  Kubernetes libraries require these modules, so `go mod tidy` raises them
  when the Kubernetes group moves to a new minor. Security fixes still pass.
- The Go version, as one PR across every `go.mod` and the `GO_VERSION`
  argument of the Dockerfiles.
- GitHub Actions, pinned to commit SHAs.
- Container base images in the Dockerfiles.
- npm packages of `headlamp-plugin`.
- Tool versions in the Makefile and workflow `env` blocks that carry a
  `# renovate: datasource=... depName=...` comment on the line above.

The library module, `github.com/dsx-ai-factory/workload-map/karta/sdk`, is
ignored. The other modules require it at `v0.0.0` through a relative `replace`,
so there is no version to bump.

The `gomodTidy` option updates each changed module's requirements and checksums.
The `generate-licenses` Make target tidies every module after Renovate applies
all dependency updates. This order prevents one module's generated files from
overwriting another module's pending update. The target also regenerates `NOTICE` and
`THIRD_PARTY_LICENSES` from Go dependencies. License generation runs for every
Renovate PR, including npm, container, and GitHub Actions updates. The generated
files are committed when their contents change. Go updates also run the broader
generation command. CI regenerates these files again and rejects stale contents.

## Branches and PRs

Each run targets `main` and the three newest release branches. Branches named
`vX.Y` and `release-X.Y` are sorted together by version.

On each release branch, Renovate puts Kubernetes patch and digest updates in one PR.
It still looks up patches separately, so a newer minor release cannot hide a patch.

Renovate groups security fixes for `golang.org/x/*` modules into one PR per target branch.
These modules often update the same indirect dependencies.

On `main`, Renovate groups routine Go toolchain minor updates with Helm and other
build tool updates. It opens a separate PR for Go patches even when a newer Go
minor release is available.

On `main`, minor and patch updates are grouped into one PR per ecosystem.
Routine major updates on `main` run on January 1, April 1, July 1, and October 1, in UTC.
Indirect Go dependencies stay on the security-only policy during this window.
Existing major-update branches stay unchanged outside that window. Major updates
remain disabled on release branches.
Release branches only receive patch, digest and security updates. Security alerts
remain enabled for non-major fixes. Security alerts that require a major upgrade
need a manual migration or the regular quarterly major update.
Nothing merges automatically. Reviewers come from
`CODEOWNERS`.

Minor and patch releases can still require code changes, especially before version
1.0. CI remains required. A failed post-upgrade task can still produce a PR with an
artifact error, so reviewers must check both generation and CI results.

The Dependency Dashboard issue lists pending and rate-limited updates, and
lets a maintainer trigger or retry one.

Every commit carries a `Signed-off-by` trailer for the bot identity, so the DCO
check passes.

## Go module eligibility

Routine tagged Go module releases wait at least two days before Renovate proposes
them. Security updates bypass this wait and the routine update schedule.
Go toolchain updates and updates from other ecosystems keep their existing policies.

Renovate filters Go module releases against the Go minor version in each
module's `go.mod`. For example, a module that declares Go 1.27 accepts declared
requirements through Go 1.27.x. This filter also applies to security updates.
A security fix that requires a newer Go minor needs a coordinated toolchain upgrade.

The filter depends on published Go version metadata. It cannot resolve missing
metadata or prove API, behavior, or Go patch compatibility. Reviewers must still
read the changes and the CI results. Release branches retain their patch and
digest updates within these limits.

## Operator Updates and Recordings

The `Renovate operators` workflow checks two groups at a time on `main` at 04:00 UTC
every Sunday and on the first day of each quarter. Only the quarterly dates
allow major upgrades. To retry one group, dispatch the workflow with its
`operator` name. Renovate rebases stale bot drafts before recording.
Each group's `check-updates.sh` supplies its release policy. Knative/Kourier and
Kubeflow/MPI update together. Trainer v2 needs an API migration. Tool, Ray runtime
and Gateway API pins are outside this workflow. Kueue, Argo Rollouts, OpenKruise
and Volcano have update checks and still need manual recordings.

Renovate opens a draft PR for the selected pins in `hack/e2e/global.env`.
A read-only job checks the diff, installs the candidate in a fresh kind cluster,
and verifies the installed versions. The recording audit compares Ginkgo's
discovery and recording reports. Each selected flow must run and write its
YAML file. Replay checks the states against the catalog.
A cert-manager change exercises KServe and the cert-manager webhook. Fake GPU
Operator exercises Grove. KAI exercises Grove and Dynamo.

A fresh runner checks the draft head, recording paths, and Git tree before
GitHub signs the commit with the bot's DCO sign-off. A read-only job runs
`make check` on that commit. The publish job verifies the signed SHA, marks
it successful, and pushes only if the draft head still matches. A retry skips
heads with successful recordings. On failure, the draft stays available for
retry. Actions retains logs, reports, installed versions, and image references
for 14 days.

Set `E2E_OPERATOR_TRACKING_ISSUE` to the full URL of an open issue in a public
repository, such as `https://github.com/OWNER/REPO/issues/123`.
Upstream uses `RENOVATE_APP_CLIENT_ID` and `RENOVATE_APP_PRIVATE_KEY`. The App
needs write access to contents, pull requests and commit statuses, and read access
to issues. Before enabling the schedule, allow the App to create branches under
`renovate-operators/`.

Forks use `GITHUB_TOKEN`. In the fork's Actions settings, allow GitHub Actions
to create pull requests. Set `base-branch` when dispatching or calling the
workflow. A reusable workflow caller must grant `contents: write`,
`pull-requests: write`, `issues: read`, and `statuses: write`. Scheduled runs
and the `main` restriction apply to upstream.

To add a group, update `config.go` and `recording_audit_test.go` under
`hack/operator-updates`. Run `make test-e2e-updates` and `make check` with
Python 3.10 or newer, then test the update in a fork.

## Testing a configuration change

### Validate the configuration and policy

The `Validate Renovate Changes` workflow runs on relevant pull requests and
supports manual runs. It uses the exact Renovate version from
`.github/workflows/renovate.yaml`, validates the configuration in strict mode,
and runs the policy regression suite. It needs no App token or repository write
permission. The regression suite tests fixed examples without dependency lookups.

For the same local checks, use Node 26 and run these commands from the repository
root. The installation uses a temporary directory and adds no project dependencies:

```bash
renovate_version=$(sed -n 's/^ *RENOVATE_VERSION: //p' .github/workflows/renovate.yaml)
renovate_prefix=$(mktemp -d)
npm install --prefix "$renovate_prefix" --ignore-scripts --no-audit --no-fund \
  --package-lock=false "renovate@$renovate_version"
export RENOVATE_PACKAGE_DIR="$renovate_prefix/node_modules/renovate"
node "$RENOVATE_PACKAGE_DIR/dist/config-validator.js" --strict renovate.json
node --test hack/renovate/policy.test.mjs
```

### Dry run

A dry run reads `renovate.json` from the working tree instead of the default
branch, looks up every dependency, and logs the branches, PRs and commit
messages it would create. It pushes nothing and opens nothing. It needs a
GitHub token that can read the repository. After the temporary installation
above, run this command from the repository root with Node 26:

```bash
RENOVATE_TOKEN=$(gh auth token) \
RENOVATE_CONFIG=$(node hack/renovate/kubernetes-limit.mjs) \
RENOVATE_CONFIG_FILE=renovate.json \
RENOVATE_REQUIRE_CONFIG=ignored \
RENOVATE_FORCE='{"baseBranchPatterns":["main","v0.2"]}' \
LOG_LEVEL=info \
node "$RENOVATE_PACKAGE_DIR/dist/renovate.js" \
  --platform=github --dry-run=full dsx-ai-factory/workload-map
```

List in `baseBranchPatterns` the branches to check, and use the Renovate
version pinned in `.github/workflows/renovate.yaml`. A dry run does not run
the post-upgrade `make` command and does not exercise the workflow or the
GitHub App token. Two warnings are expected: the post-upgrade task does not
match `allowedCommands`, and the default `gitAuthor` is used. The workflow
sets both.

### Workflow run

The workflow can only be started by hand once it is on the default branch.
Start it from Actions, Renovate, Run workflow, with the `debug` log level,
and check:

1. The token step passes. A failure here means the App is not installed on
   the repository, or a repository secret is missing or wrong.
2. The base branch step prints `main` and the three newest release branches.
3. The identity step prints the App's bot name and its noreply address.
4. The Dependency Dashboard issue exists and lists the pending updates.
5. On a Go modules PR, the commit carries the regenerated files when they
   changed, and the DCO and CI checks pass.
