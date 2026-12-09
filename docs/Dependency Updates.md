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

## Operator updates and recordings

`Renovate operators` runs separately every Sunday at 04:00 UTC. It updates the
operator pins in `hack/e2e/global.env` on `main`. Each operator group gets its
own job, with at most two jobs running together. The workflow can also run one
group manually through its `operator` input.

The Go tool in [`hack/renovate-operators`](../hack/renovate-operators/README.md)
generates Renovate's JSON configuration from the existing `check-updates.sh`
wrappers. Those wrappers own the release repositories, tag prefixes, channels,
and retractions. Knative/Kourier and Kubeflow/MPI stay grouped. Trainer v2
requires an API migration and is excluded. Tool pins, Ray runtime, and Gateway
API are outside this operator update job.

The update checker also tracks Kueue, Argo Rollouts, OpenKruise, and Volcano.
These four groups still require manual recording when their pins change.

For each candidate, the same CI job runs these steps:

1. Renovate changes the pins and opens or updates a draft PR. Its body links
   the CI run and tracking issue.
2. The Go tool fetches the PR's exact commit and checks that it changes only
   the selected pins and recording paths.
3. Create a fresh kind cluster, run the install/verify scripts, check the
   installed versions, and discover every selected flow through Ginkgo.
4. Record those flows, reject missing, skipped, failed, or stale fixtures,
   replay the recordings, and remove the temporary cluster.
5. Commit the recordings with the bot identity and DCO, then run `make check`
   on that commit.
6. Push the tested commit only if the PR branch has not changed, and set the
   recording status to success. The PR stays a draft; nothing merges automatically.

An unchanged PR head with successful recordings is skipped, even after a
maintainer marks it ready. A new unverified update returns to draft before
recording and requires review again.

A recording or validation failure leaves the draft version-bump PR visible
without a new recording commit. The failed CI run contains the diagnostics.
Retry it by running the workflow for the same operator group. Logs, JUnit
reports, installed versions, and image references remain available as Actions
artifacts for 14 days.

Infrastructure updates also exercise workloads: cert-manager runs KServe and
Karta's cert-manager webhook tests; Fake GPU Operator runs Grove; KAI runs
Grove and Dynamo. The infrastructure smoke tests still verify certificate
issuance, GPU allocation, and scheduling. Recordings keep their workload
operator version paths; the CI evidence identifies the infrastructure versions.
Passing these flows proves the tested configuration, not every deployment.

### Repository setup

The upstream workflow reuses `RENOVATE_APP_CLIENT_ID` and
`RENOVATE_APP_PRIVATE_KEY`. The App needs contents, pull requests and commit
statuses write access, plus issues read access. Set the repository variable
`E2E_OPERATOR_TRACKING_ISSUE` to the full URL of an open issue in a public
repository, for example `https://github.com/OWNER/REPO/issues/123`. The Go tool
checks it before starting Renovate.

Forks use `GITHUB_TOKEN` and the `github-actions[bot]` identity. Enable GitHub
Actions to create pull requests in the fork's Actions settings. Fork schedules
are disabled, but manual and reusable workflow calls are supported. Their
`base-branch` input can target a validation branch. Upstream always uses `main`.
PR creation and recording run in the same job. This also works with the fork's
`GITHUB_TOKEN`, whose PR events do not start another workflow. The automation
requires GitHub Actions. Node runs Renovate itself; configuration generation
and recording orchestration use the Go tool.

### Extending and testing operator automation

Add the operator's pin variables and workload coverage to
`hack/renovate-operators/config.go`. Release rules still belong in its checker wrapper.
Add each recorded kind to `test/e2e/cmd/verify-operator-update`; flow names are
discovered from the suite, so adding a flow does not require another list.
Test a real update in a fork before enabling or changing its coverage.

```sh
make test-renovate-operators
make check
make lint-shell
```

`make check` includes the automation module and the Go recording validator.
The standalone automation module uses only the Go standard library. Its offline
tests need Go and Git; policy capture also exercises the existing Bash wrappers.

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
