<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Headlamp Plugin UI e2e Tests - Design Doc

Status: draft for review. The tool described here is implemented in `headlamp-plugin/e2e`.

## 1. Context and background

The Karta Headlamp plugin adds a Workloads view, a Definitions view and a Workload Details view to Headlamp. The plugin has unit tests, but they mock the Headlamp hooks. A change can pass every unit test and still break what a user sees: a column, a filter, a status, a row count, or the way several clusters are combined.

This document proposes a UI e2e tool that runs the built plugin in a real Headlamp, against real Kubernetes API servers, and drives it in a browser the way a user does. The aim is that every refactor or dependency update of the plugin can be checked for UI breaks before it is merged.

The first version is manual. It has no CI job and no make target. CI is a later step (section 13).

## 2. Goals and non-goals

Goals:

- Run the real, built plugin in a real Headlamp, not a mock of it.
- Cover the Workloads and Definitions views for one cluster and for several clusters.
- Cover a cluster with Karta installed and a cluster without it.
- Cover the filters, the columns, the statuses, and the empty states.
- Create the clusters at the start and delete them at the end, and delete nothing the tool did not create.
- Keep every cluster name and expected value in files, not hard-coded in a test.

Non-goals for this version:

- CI integration and a make target.
- A mocked tier that controls Headlamp responses exactly (discovery errors, stalled requests).
- Pods in the fixtures, and tests of the workload details page.
- Visual regression (screenshot comparison).

## 3. Glossary

| Term | Definition |
|---|---|
| KWOK | Kubernetes WithOut Kubelet. It runs a real API server and simulates nodes and pods. |
| kwokctl | The CLI that creates and deletes KWOK clusters. |
| Fixture | A Kubernetes manifest the tool applies to a cluster so the tests have workloads to look at. |
| Member | One cluster the tool creates, defined in `config.yaml`. |
| State file | `.artifacts/state.json`. It lists everything the tool created and is the only input of teardown. |
| Page object | A class that wraps one part of the UI, such as a table, so a test reads as a user flow. |

## 4. Proposed design, high level

The tool has two parts:

- A CLI orchestrator (`up`, `down`, `reload`) that builds the plugin, creates the clusters, applies the fixtures, and starts Headlamp.
- A Playwright test suite that opens the Headlamp the CLI started and checks the two views.

```
npm run up
  |
  +-- build the plugin (dist) and the Headlamp image
  +-- create KWOK clusters, one at a time, and apply fixtures
  +-- start Headlamp (container) with a kubeconfig that names every cluster
  +-- write .artifacts/env.json (Headlamp address, cluster names)

npm test
  |
  +-- Playwright reads env.json, opens Headlamp in Chromium
  +-- each test selects the clusters it needs and checks a view

npm run down
  |
  +-- delete exactly what state.json lists
```

The CLI and the tests share nothing except two files: `config.yaml` (what to create) and `.artifacts/env.json` (what was created).

## 5. Environment

### 5.1 Clusters

The tool creates three KWOK clusters, named `<prefix>-<member>`:

| Cluster | Karta | Workloads | Purpose |
|---|---|---|---|
| `karta-ui-karta` | installed, with one Karta CR | 4 JobSets, 2 LeaderWorkerSets, 1 RayCluster, 1 Deployment | The Karta path: Origin and Ready columns, cluster-installed definitions. |
| `karta-ui-plain` | not installed | 3 JobSets, 2 RayClusters | The embedded-catalog path, and a second cluster for the multi-cluster cases. |
| `karta-ui-empty` | not installed | none | The empty states. |

Each cluster gets the same simulated node and the same minimal CRDs (JobSet, LeaderWorkerSet, RayCluster) so the workload kinds are served. The CRDs keep unknown fields and have a status subresource, so a fixture can carry a realistic spec and a status.

The Kubernetes version is pinned (`v1.36.1`) through the `KWOK_KUBE_VERSION` environment variable, because `kwokctl` has no flag for it.

### 5.2 Why KWOK

Three options were weighed:

| Option | Real API server | Pods | Cost | Verdict |
|---|---|---|---|---|
| Mocked API (route interception) | no | no | lowest | Right for exact error control. Planned as a later tier. |
| kind | yes | real | slow, heavy | Too slow and heavy for a test that only needs objects. |
| KWOK | yes | simulated | light | Chosen. Real discovery, list and watch, and pods can be added later without a kubelet. |

Pods are needed in later phases, and KWOK simulates them: a pod with `spec.nodeName` on a node annotated `kwok.x-k8s.io/node: fake` becomes Running.

### 5.3 Fixtures

Fixtures live in `src/fixtures/`, one directory per member plus a shared `base/`:

```
src/fixtures/
  base/     nodes.yaml, crds/{jobset,leaderworkerset,raycluster}.yaml
  karta/    namespaces, JobSets, LeaderWorkerSets, RayCluster, Deployment
  plain/    namespaces, JobSets, RayClusters
  empty/    one namespace
```

The workloads are chosen to produce every status the views must show:

| Workload | Cluster | Status it must show |
|---|---|---|
| train-running, serve-available, ray-main, web, batch-running, ray-ready | karta, plain | Running |
| train-failed, batch-failed, ray-broken | karta, plain | Failed |
| train-done | karta | Completed |
| train-mixed | karta | Initializing and Running together |
| serve-progressing | karta | Initializing |
| batch-unavailable | plain | Unavailable (its status cannot be evaluated) |

Only an object without a controller owner reference is a row in the Workloads table, so no fixture has one. Fixtures are applied with server-side apply, and the status is applied separately through the status subresource. Image names are placeholders under `ghcr.io/example`.

### 5.4 Headlamp

Headlamp runs as a container from the official image, pinned by digest (`v0.46.0`). The tool builds a thin image on top of it that copies `headlamp-plugin/dist` and `package.json` into `/headlamp/plugins/karta/`. This is the same layout a deployed Headlamp uses, so the plugin loads the way it does for a user.

One kubeconfig serves all clusters. It is generated from `kwokctl get kubeconfig` with:

- the host set to `host.docker.internal`, so the container reaches the API servers on the host (`--add-host host.docker.internal:host-gateway`);
- the certificate authority dropped, because that address is not in the server certificate;
- one context per cluster, named after the cluster, because Headlamp names a cluster after its context.

The container publishes `127.0.0.1` on a random port. A restart (`reload`) reuses the same port, so the address in `env.json` stays valid.

## 6. Tool layout

```
headlamp-plugin/e2e/
  README.md
  config.yaml              cluster names, pinned versions, fixture sets
  package.json             scripts: up, down, reload, test, tsc, format, format:check
  playwright.config.ts
  tsconfig.json
  src/
    cli/
      index.ts             up, down, reload, preflight, teardown, signal handling
      config.ts            loads and validates config.yaml
      state.ts             the state file
      paths.ts             every path the tool uses
      env/
        clusters.ts        create, delete and list KWOK clusters
        fixtures.ts        apply the CRDs, the Karta CRD and CRs, and the workloads
        headlamp.ts        build the plugin and the image, kubeconfig, start and wait
      lib/
        exec.ts            run a program without a shell, with interrupt support
        kubectl.ts         kubectl with retries on timeouts, and the API readiness wait
        poll.ts            one poll loop used by every wait
    fixtures/              see 5.3
    tests/
      workloads.spec.ts
      definitions.spec.ts
      support/
        env.ts             reads env.json
        expected.ts        reads the fixtures and the catalog for expected rows
        test.ts            the Playwright fixture that gives a test the app
        pages/
          app.ts           cluster selection and navigation
          table.ts         a Headlamp table: headers, rows, pagination, filters
  .artifacts/              generated and gitignored: state, env, kubeconfigs, image context
```

### 6.1 config.yaml

```yaml
clusters:
  prefix: karta-ui
  kwokVersion: v0.8.0
  kubernetesVersion: v1.36.1
  members:
    karta: { karta: true, fixtures: karta, kartaCRs: [docs/catalog/batch-job-v1.yaml] }
    plain: { karta: false, fixtures: plain }
    empty: { karta: false, fixtures: empty }
headlamp:
  image: ghcr.io/headlamp-k8s/headlamp
  version: v0.46.0
  digest: sha256:...
```

Every name is validated against a strict pattern when the file is loaded, because names reach docker arguments and a Dockerfile. The digest must be a sha256.

## 7. Lifecycle

### 7.1 up

1. Preflight. Refuse to start if a state file exists, Docker is not running, `kwokctl` is not the pinned version, `kubectl` is missing, or a cluster, container, or image tag with a target name already exists. Print a warning when the host load is high.
2. Build the plugin (`make karta-wasm`, then `npm run build`), unless `--skip-build`.
3. For each member, one at a time: record it in the state file, create the cluster, wait for `/readyz`, apply the fixtures.
4. Build the Headlamp image, write the kubeconfig, start the container, wait until Headlamp serves every cluster and has loaded the plugin.
5. Write `env.json`.

Clusters are created one at a time. Two parallel creates picked the same API server port, and one kubeconfig then pointed at the other cluster.

Each resource is recorded in the state file before it is created, so a create that is interrupted is still cleaned up.

### 7.2 down and failure handling

`down` reads only the state file and deletes the container, the clusters, and the image it lists, then the generated files. It never matches by name, so a cluster of the developer is never touched.

- If `up` fails, it removes what it created, unless `--keep` is given.
- On SIGINT or SIGTERM, `up` stops the step that is running, removes what it created, and exits with 130 or 143. A second signal exits at once.
- If a deletion fails, the state file is kept so `down` can be run again.
- The state file is written atomically, so a crash never leaves a half-written file.
- An unknown option is an error, so a typo of `--keep` cannot delete a setup the developer wanted to keep.

### 7.3 reload

After a plugin change, `reload` rebuilds the plugin and the image and replaces only the Headlamp container, on the same port. The clusters and fixtures stay. The running Headlamp is replaced only after the build succeeds.

## 8. Tests

### 8.1 How a test works

Each test starts in a fresh browser context and selects the clusters it needs through Headlamp's own chooser: connect each cluster on the Home page, tick it, and click View Clusters. Then it opens a view and reads the table the way a user sees it, page by page (the tables show 15 rows at a time).

A page object per concern keeps the specs readable: `HeadlampApp` for selection and navigation, `Table` for headers, rows, pagination, and filters.

### 8.2 Test list

| View | What it checks |
|---|---|
| Workloads | The table lists every fixture workload of two clusters once. |
| Workloads | Each workload shows its expected status. |
| Workloads | The Cluster column appears only when several clusters are selected. |
| Workloads | The Status filter offers single phases, adds and removes phases, and finds a workload with two phases by either. |
| Workloads | A workload whose status cannot be evaluated is filtered as Unavailable. |
| Workloads | A cluster with no workloads says so. |
| Definitions | The embedded catalog is listed, with its banner and without the Origin and Ready columns, when no cluster has Karta. |
| Definitions | A Karta installed on a cluster is listed with its origin, and the banner is gone. |
| Definitions | Each definition has one row per cluster, never merged. |
| Definitions | The Instances count of each definition is the number of workloads of its kind. |

### 8.3 Where expected values come from

- The set of rows a table must list is read from the fixture files and from `docs/catalog`, so editing a fixture changes the expectation with it.
- The statuses and the Instances counts are typed in the specs. They are an independent oracle: if a status evaluation breaks, the expectation does not break with it.
- A few definition names are pinned (some listed, one experimental definition absent), so a wrong rule shared by the plugin and the test is still caught.

### 8.4 Reliability rules

- Exact-list assertions poll, because rows arrive kind by kind and a slow cluster can answer late.
- Headlamp shows a "Try Again" page when a cluster is slow to answer its authentication probe. A user would press it, so the helper presses it, but at most three times. Each press is recorded as an annotation on the test, and a fourth press fails the test. This keeps a real regression from hiding behind retries.
- No test retries (`retries: 0`) and one worker, because the tests share the clusters.
- `kubectl` calls retry on transient timeouts, and the API server must answer `/readyz` before fixtures are applied.

## 9. Technology choices

| Concern | Choice | Version | Why |
|---|---|---|---|
| Language | TypeScript | 7.x | Same language as the plugin, so contributors need nothing new. |
| Test runner | Playwright Test | 1.65 | See 9.1. |
| CLI runner | tsx | 4.x | Runs the TypeScript CLI without a build step. |
| YAML | yaml | 2.x | Reads config and fixtures. |
| Clusters | kwokctl, docker runtime | v0.8.0 | See 5.2. |
| Kubernetes | pinned through `KWOK_KUBE_VERSION` | v1.36.1 | Reproducible runs. |
| Headlamp | official container image, pinned by digest | v0.46.0 | The same artifact users run. |
| Browser | Chromium (Playwright) | bundled | One browser is enough for a plugin UI. |

All dependencies are development dependencies with MIT or Apache-2.0 licenses.

### 9.1 Playwright over Cypress

- Headlamp's own e2e suite uses Playwright, so the selectors, page-object style, and CI knowledge carry over.
- Playwright has auto-waiting locators, `expect.poll`, traces, and a reporter out of the box.
- Cypress would add a second browser-test stack with no gain for this plugin.

### 9.2 Prior art

Projects cloned locally were compared:

- Headlamp's own e2e tests use Playwright with page objects, mock the API with route interception, and poll with `expect.poll` and `toPass`. They never press the Try Again button in normal tests. This tool adopts the page objects and polling, and caps the Try Again presses.
- A plugin example in a sibling repository starts a cluster and Headlamp from a script and deletes by fixed name, including anything with the same name that existed before. This tool uses a state file and refuses to start over an existing name instead.
- The repository's own e2e shell scripts clean up through traps and exit 130 or 143 on a signal. The tool follows the same exit codes.

No comparable project keeps a teardown state file, so that part of the design has no direct precedent.

## 10. Security and robustness

- No credentials are committed. The generated kubeconfigs and certificates live under `.artifacts/`, which is gitignored and mode 0700.
- The Headlamp kubeconfig is mode 0644 inside that directory, because the container user must read it through a bind mount. The directory mode keeps other host users out.
- Programs run without a shell, so arguments are never parsed or expanded.
- Names from `config.yaml` are validated before they reach a Dockerfile or a command.
- The Headlamp image is pinned by digest. Nothing downloads and runs unpinned code.
- The published port binds to `127.0.0.1` only.

## 11. Known limits

- Manual only. There is no CI job and no make target.
- A saturated host makes API servers slow. Headlamp then shows "Failed to get authentication information", and the control-plane containers can restart. Stop other clusters and run again. The tool warns when the host load is high.
- Only the cluster tier exists. Tests that need exact control of Headlamp responses need the mocked tier.
- The fixtures have no pods.
- The Linux bind-mount permission fix was not run on Linux.

## 12. Alternatives considered

| Alternative | Why not |
|---|---|
| kind clusters | Heavy and slow to start, and real pods are not needed for these views. |
| Only a mocked API | Does not exercise real discovery, list, and watch. Kept for a later tier. |
| Cypress | See 9.1. |
| Shell scripts for setup | Harder to validate, test, and keep portable than a typed CLI. |
| One cluster with and without Karta in turn | Cannot test the multi-cluster cases, which are a main risk. |

## 13. Future work

1. Run the remaining tests per view (more filters, sorting, search, the refresh interval).
2. Add pods to the fixtures, and test the workload details page.
3. Add the mocked tier for discovery errors, retries, and stalled requests.
4. Add a CI job and a make target, with the Playwright report as an artifact.
5. Add lint to the plugin checks for `e2e/`, or its own lint job.
