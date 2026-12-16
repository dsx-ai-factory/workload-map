<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Headlamp Plugin UI e2e Tests - Design Doc

Status: draft for review. The tool described here is planned and will live in `headlamp-plugin/e2e`.

## 1. Context and Background

The Karta Headlamp plugin adds a Workloads view, a Definitions view and a Workload Details view to Headlamp. The plugin has unit tests, but they mock the Headlamp hooks. A change can pass every unit test and still break what a user sees: a column, a filter, a status, a row count, or the way several clusters are combined.

This document proposes a UI e2e tool that runs the built plugin in a real Headlamp and drives it in a browser the way a user does. It has two flows that differ in where the data comes from: one serves scripted data from a stub API and needs no cluster, the other uses real kind clusters. The aim is that every refactor or dependency update of the plugin can be checked for UI breaks before it is merged.

The Karta engine runs in the plugin as WASM built from the Go code. A change to that code can break what the plugin shows, so it has to be checked on every change. That needs a flow that is quick and stable. Real clusters are slower and can be flaky on a loaded host, so they cannot gate each engine change. This is why there are two flows.

`make test-replay` already proves, offline, that the engine reads the recorded state of every catalog definition. It runs the Go code natively, so it does not cover the compiled `karta.wasm` or the way the plugin shows the engine's output. This tool covers that boundary in two parts. A WASM replay tier (8.6) runs the same recordings through the built `karta.wasm` in Node, with no Headlamp and no browser. The browser flows check only that the plugin renders what the engine returns. Engine correctness is proved by the replay suite and the WASM replay tier, never by the browser.

The first version is manual. It has no CI job and no make target. Section 8.5 defines which flow must run on which kind of change, so CI can be wired later (section 13).

## 2. Goals and Non-Goals

Goals:

- Run the real, built plugin in a real Headlamp, not a mock of it.
- Cover the Workloads and Definitions views for one cluster and for several clusters, and the error states of the Workload Details view.
- Cover a cluster with Karta installed and a cluster without it.
- Check that the plugin renders every phase the WASM engine returns, quickly and without a cluster: one object per phase, several chips in severity order, and Undefined with and without the definition link. These tests do not check engine correctness. That stays with the replay suite and the WASM replay tier.
- Run every catalog definition through the built `karta.wasm`, without a browser, so a change to the Go code or to `docs/catalog` is checked on every change (8.6).
- Cover failures a real cluster cannot produce on demand: a forbidden kind, an unreachable cluster, a stalled cluster.
- Cover the filters, the columns, the statuses, and the empty states.
- In the cluster-backed flow, create the clusters at the start and delete them at the end, and delete nothing the tool did not create.
- Keep cluster names, fixtures and scenario data in files, not hard-coded in a test. The one exception is the independent expectations of the cluster-backed flow, which are typed in its specs on purpose (8.3).
- Check the tool's own code with type check, lint and format check from the first version.

Non-goals for this version:

- CI integration and a make target.
- Pods in the fixtures, and the Workload Details tests that need pods or child objects (8.2, deferred cases).
- Visual regression (screenshot comparison).

## 3. Glossary

| Term | Definition |
|---|---|
| kind | Kubernetes IN Docker. It runs a real cluster, with a real kubelet, in one Docker container per node. |
| Node image | The `kindest/node` image that sets the Kubernetes version of a kind cluster. |
| Fixture | A Kubernetes manifest the tool applies to a cluster so the tests have workloads to look at. |
| Member | One cluster the tool creates, defined in `config.yaml`. |
| State file | `.artifacts/state.json`. It lists everything the tool created and is the only input of teardown. |
| Page object | A class that wraps one part of the UI, such as a table, so a test reads as a user flow. |
| Flow | One of the two ways to run the tests: cluster-independent or cluster-backed. Each is its own package. |
| Stub API | A small local server that answers Kubernetes API requests from scripted data. It is the data source of the cluster-independent flow. |
| Scenario | A data file that tells the stub which clusters, kinds and objects to serve and how each kind behaves. |

## 4. Proposed Design, High Level

The tool is an npm workspace with two flows and a shared package. Both flows run the same built plugin in the same Headlamp image and drive it with the same page objects. They differ in what Headlamp reads.

| Flow | Package | Data comes from | Needs | Script |
|---|---|---|---|---|
| Cluster-independent | `cluster-independent` | A stub API that serves scripted objects | Docker | `npm run test:independent` |
| Cluster-backed | `cluster-backed` | Real kind clusters | Docker, kind, kubectl | `npm run test:backed` |

Each flow has its own CLI (`up`, `down`), its own Playwright config and its own `.artifacts/` directory. The two can run at the same time, on different ports, and can be scheduled apart in CI.

Each flow has two parts:

- A CLI orchestrator that builds the plugin, prepares the data source, and starts Headlamp.
- A Playwright test suite that opens the Headlamp the CLI started and checks the two views.

The cluster-independent flow runs these steps:

```
npm run up
  |
  +-- build the plugin (dist) and the Headlamp image
  +-- create a Docker network and start the stub API container on it, one port per scripted cluster
  +-- start Headlamp (container) on the same network, with a kubeconfig whose contexts point at the stub
  +-- write .artifacts/env.json (Headlamp address, stub control address, cluster names)

npm test
  |
  +-- each test loads a scenario into the stub, opens Headlamp, and checks a view

npm run down
  |
  +-- stop the containers and remove the network
```

The cluster-backed flow runs these steps:

```
npm run up
  |
  +-- build the plugin (dist) and the Headlamp image
  +-- create kind clusters, one at a time, and apply fixtures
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

A flow's CLI and its tests share nothing except two files: what to create (`config.yaml` or the scenarios) and `.artifacts/env.json` (what was created).

## 5. Environment

Sections 5.1 and 5.2 describe the cluster-backed flow. The fixtures in 5.3 and the Headlamp image in 5.4 are used by both flows. Sections 5.5 and 5.6 describe the stub API of the cluster-independent flow.

### 5.1 Clusters

The tool creates three kind clusters, named `<prefix>-<member>`. Each has one control-plane node and no workers, set by `clusters.workers` in `config.yaml` (6.1). The kind config of the repository's own e2e adds two workers because its suite runs real operators. These clusters only serve objects, so one node is enough:

| Cluster | Karta | Workloads | Purpose |
|---|---|---|---|
| `karta-ui-karta` | installed, with a Karta CR for each of the three kinds | 4 JobSets, 2 LeaderWorkerSets, 1 RayCluster | The Karta path: Origin and Ready columns, cluster-installed definitions. |
| `karta-ui-plain` | not installed | 3 JobSets, 2 RayClusters | The embedded-catalog path, and a second cluster for the multi-cluster cases. |
| `karta-ui-empty` | not installed | none | The empty states. |

Each cluster gets the same minimal CRDs (JobSet, LeaderWorkerSet, RayCluster) so the workload kinds are served. No controller runs for these kinds, so the status a fixture applies stays as applied. The CRDs keep unknown fields and have a status subresource, so a fixture can carry a realistic spec and a status.

The tool pins nothing itself. It reads `KIND_VERSION`, `KIND_NODE_IMAGE` and `KUBECTL_VERSION` from `hack/e2e/global.env`, the same pins the repository's other e2e use, so there is one place to update. The node image sets the Kubernetes version, so it does not float with the `kind` binary.

### 5.2 Why Kind

Three options were weighed:

| Option | Real API server | Pods | Cost | Verdict |
|---|---|---|---|---|
| Mocked API (route interception) | no | no | lowest | Not used. The stub API of the cluster-independent flow gives the same error control and keeps the real path from Headlamp to the plugin (section 12). |
| KWOK | yes | simulated | light | Fast to start, but nodes and pods are simulated, so a later phase with pods would test a simulation. |
| kind | yes | real | heavier | Chosen. Real discovery, list and watch, a real kubelet, and the tool the repository's other e2e scripts already use. |

Pods are needed in later phases, and kind runs them for real, so no simulation or node annotation is involved.

### 5.3 Fixtures

Fixtures live in `packages/shared/src/fixtures/`, one directory per member plus a shared `base/`. Both flows use them: the cluster-backed flow applies them with `kubectl`, and the cluster-independent flow serves the same objects from the stub, so a row means the same in both:

```
fixtures/
  base/     crds/{jobset,leaderworkerset,raycluster}.yaml
  karta/    namespaces, JobSets, LeaderWorkerSets, RayCluster
  plain/    namespaces, JobSets, RayClusters
  empty/    one namespace
```

The workloads are chosen to produce five statuses: Running, Failed, Completed, Initializing and Unavailable. The cluster-independent `engine` tests cover the full phase matrix (8.2). Each name belongs to exactly one cluster, so the karta cluster has 7 workloads and the plain cluster has 5:

| Workload | Kind | Cluster | Status it must show |
|---|---|---|---|
| train-running | JobSet | karta | Running |
| train-failed | JobSet | karta | Failed |
| train-done | JobSet | karta | Completed |
| train-mixed | JobSet | karta | Initializing and Running together |
| serve-available | LeaderWorkerSet | karta | Running |
| serve-progressing | LeaderWorkerSet | karta | Initializing |
| ray-main | RayCluster | karta | Running |
| batch-running | JobSet | plain | Running |
| batch-failed | JobSet | plain | Failed |
| batch-unavailable | JobSet | plain | Unavailable (its status cannot be evaluated) |
| ray-ready | RayCluster | plain | Running |
| ray-broken | RayCluster | plain | Failed |

The empty cluster has no workloads. The table gives these Instances counts: JobSet 4 on karta and 3 on plain, LeaderWorkerSet 2 on karta, RayCluster 1 on karta and 2 on plain.

Only an object without a controller owner reference is a row in the Workloads table, so no fixture has one. Fixtures are applied with server-side apply, and the status is applied separately through the status subresource. Image names are placeholders under `ghcr.io/example`.

### 5.4 Headlamp

Headlamp runs as a container from the official image, pinned by digest (`v0.46.0`). The tool builds a thin image on top of it that copies `headlamp-plugin/dist` and `package.json` into `/headlamp/plugins/karta/`. This is the same layout a deployed Headlamp uses, so the plugin loads the way it does for a user.

The image is the same in both flows. The kubeconfig below is the cluster-backed one. In the cluster-independent flow, each context points at a stub port, by the stub's container name, with a plain `http://` server and no credentials (5.5).

One kubeconfig serves all clusters. It is built from `kind get kubeconfig --internal` of each cluster, with:

- the container joined to the `kind` Docker network, so it reaches each API server by its control-plane container name (`<cluster>-control-plane:6443`), which is in the server certificate;
- the certificate authority kept, so Headlamp verifies the API server and nothing is disabled;
- one context per cluster, named after the cluster, because Headlamp names a cluster after its context.

The container publishes `127.0.0.1` on a random port. A restart (`reload`) reuses the same port, so the address in `env.json` stays valid.

### 5.5 Stub API

The stub is a small Node HTTP server in `cluster-independent/src/stub-api`. It needs no dependency beyond Node. It runs as a container, from a Node image pinned by digest with the stub source mounted, on a Docker network the tool creates for the flow. The Headlamp container joins the same network and reaches the stub by its container name, one port per scripted cluster, so the setup is the same on Docker Desktop and on a Linux runner and needs no `host.docker.internal` or `host-gateway`. The stub publishes only its control port, on `127.0.0.1`, for the tests.

It serves what the plugin and Headlamp ask for:

- discovery: `/api`, `/api/v1`, `/apis` and `/apis/<group>/<version>`;
- lists of each workload kind, cluster-wide and per namespace, and the watch form, which stays open and sends the initial objects;
- the Karta CRD, the Karta list, and the CRD list;
- `SelfSubjectAccessReview`, answered from the scenario;
- namespaces, and the version and health endpoints Headlamp calls on start.

A request the stub does not know is logged and answered with 404, so a missing endpoint shows up on the first run. The final list is settled while the first version is built.

### 5.6 Scenarios

A scenario is a data file. It says which clusters exist, which kinds each serves, which objects each list returns, and how each kind behaves: normal, 403, 500, delayed, or absent. The objects come from the shared fixtures (5.3) plus per-scenario overrides. A test loads a scenario into the running stub through a control endpoint before it opens Headlamp. The statuses are plain data, so adding a case to the status matrix means adding a row.

## 6. Tool Layout

```
headlamp-plugin/e2e/
  README.md
  package.json                  private npm workspace; scripts: test:independent, test:backed, tsc, lint, format, format:check
  tsconfig.base.json
  packages/
    shared/                     @karta-e2e/shared: no tests, no CLI
      src/
        headlamp/               build the plugin and the image, start, wait for and stop the container
        pages/                  app.ts, table.ts (page objects)
        expected/               catalog reader and phase expectations
        fixtures/               the workload YAML used by both flows (refer to 5.3)
        lib/                    exec, poll, state file
    cluster-independent/        @karta-e2e/cluster-independent
      playwright.config.ts
      src/
        cli/                    up, down
        stub-api/               the stub (5.5)
        scenarios/              one data file per scenario (5.6)
      tests/*.spec.ts
      .artifacts/               generated and gitignored: state, env
    cluster-backed/             @karta-e2e/cluster-backed
      config.yaml
      playwright.config.ts
      src/
        cli/                    up, down, reload, preflight, teardown, signal handling
          env/                  clusters, fixtures, kubeconfig
      tests/*.spec.ts
      .artifacts/               generated and gitignored: state, env, kubeconfigs, image context
```

Each flow's package has its own `up`, `down` and `test` scripts. The root scripts `test:independent` and `test:backed` run one flow. The root `tsc`, `lint` and `format:check` scripts check every package. The packages depend on `shared` and never on each other.

### 6.1 config.yaml (Cluster-Backed)

```yaml
clusters:
  prefix: karta-ui
  workers: 0
  members:
    karta:
      karta: true
      fixtures: karta
      kartaCRs:
        - docs/catalog/jobset-x-k8s-io-jobset-v1alpha2.yaml
        - docs/catalog/leaderworkerset-x-k8s-io-leaderworkerset-v1.yaml
        - docs/catalog/ray-io-raycluster-v1.yaml
    plain: { karta: false, fixtures: plain }
    empty: { karta: false, fixtures: empty }
headlamp:
  image: ghcr.io/headlamp-k8s/headlamp
  version: v0.46.0
  digest: sha256:...
```

The Karta CRs are the definitions of the kinds the fixtures contain, so the cluster-installed definitions resolve real workloads instead of an unrelated kind. The plain cluster has no Karta CR, so it keeps covering the embedded catalog.

`workers` is the number of worker nodes in each cluster. It is 0 while the fixtures have no pods. Adding pods can raise it to 2, the shape of the repository's own e2e, with no change to the tests (13.1). The kind and kubectl versions and the node image are not in this file. They come from `hack/e2e/global.env` (5.1). Every name is validated against a strict pattern when the file is loaded, because names reach docker arguments and a Dockerfile. The digest must be a sha256.

## 7. Lifecycle of the Cluster-Backed Flow

### 7.1 up

1. Preflight. Refuse to start if a state file exists, Docker is not running, `kind` is not the version pinned in `global.env`, `kubectl` is missing, or a cluster, container, or image tag with a target name already exists. Print a warning when the host load is high.
2. Build the plugin (`make karta-wasm`, then `npm run build`), unless `--skip-build`.
3. For each member, one at a time: check again that the cluster name is free, record the member in the state file as `creating` with the start time, create the cluster with `kind create cluster --name <cluster> --image $KIND_NODE_IMAGE`, record the ID of its control-plane container and mark the member `created`, wait for the nodes to be Ready and for `/readyz`, apply the fixtures.
4. Build the Headlamp image, write the kubeconfig, start the container, wait until Headlamp serves every cluster and has loaded the plugin.
5. Write `env.json`.

Clusters are created one at a time, to keep the load on the host low (section 11).

Each resource is recorded in the state file before it is created, so a create that is interrupted is still cleaned up. A recorded resource is deleted only if this run owns it, because another actor can create the same name between preflight and the create:

- A member marked `created` is deleted only if its control-plane container still has the recorded ID.
- A member still marked `creating` (the create was interrupted, or failed because the name already existed) is deleted only if its control-plane container was created after the recorded start time. Otherwise the entry is dropped and the cluster is left alone.

### 7.2 down and Failure Handling

`down` reads only the state file and deletes the container, the clusters, and the image it lists, then the generated files. It never matches by name alone and applies the ownership rule of 7.1, so a cluster of the developer is never touched.

- If `up` fails, it removes what it created, unless `--keep` is given.
- On SIGINT or SIGTERM, `up` stops the step that is running, removes what it created, and exits with 130 or 143. A second signal exits at once.
- If a deletion fails, the state file is kept so `down` can be run again.
- On failure, `up` exports the kind logs of its clusters into `.artifacts/` (`kind export logs`), so CI can upload them.
- The state file is written atomically, so a crash never leaves a half-written file.
- An unknown option is an error, so a typo of `--keep` cannot delete a setup the developer wanted to keep.

### 7.3 reload

After a plugin change, `reload` rebuilds the plugin and the image and replaces only the Headlamp container, on the same port. The clusters and fixtures stay. The running Headlamp is replaced only after the build succeeds.

### 7.4 Lifecycle of the Cluster-Independent Flow

`up` builds the plugin and the image, creates the Docker network, starts the stub container, starts the Headlamp container, waits until Headlamp serves every scripted cluster and has loaded the plugin, and writes `env.json`. `down` stops the two containers and removes the network. The flow records what it started in a state file, so `down` removes exactly that and never matches by name. There are no clusters to create, so a failed `up` only removes the containers and the network. The signal rules of 7.2 apply.

## 8. Tests

### 8.1 How a Test Works

Each test starts in a fresh browser context and opens the clusters it needs directly, by URL or by preloading Headlamp's saved cluster selection, so no test depends on the markup of Headlamp's Home page. One test, tagged `ui`, goes through the chooser the way a user does: connect each cluster on the Home page, tick it, and click View Clusters. Then each test opens a view and reads the table the way a user sees it, page by page (the tables show 15 rows at a time).

A page object per concern keeps the specs readable: `HeadlampApp` for opening clusters and navigation, `Table` for headers, rows, pagination, and filters.

### 8.2 Test List

The cluster-independent flow has the tests below. The tag says when each test must run (8.5).

| Tag | What it checks |
|---|---|
| engine | One scripted object per phase (all nine phases) shows the expected chip. This checks that each phase the engine returns is rendered, not that the engine maps a kind correctly. Adding a case is adding a data row. |
| engine | A workload that matches several phases shows several chips in severity order. A workload with no mapping shows Undefined, with or without the definition link. These cover three kinds out of about 27, so the mapping of the other kinds is checked by the WASM replay tier (8.6). |
| ui | A kind that returns 403 or 500 and a kind with zero instances look different. An unreachable cluster keeps the rows of the other cluster. The operator hint shows only for a definition that is not Ready. |
| ui | The chooser on Headlamp's Home page selects the clusters a user ticks and opens the same views as a direct URL. |
| ui | The filters, the pagination and the Cluster column work with a scripted 200 workloads across three clusters, including cluster names that contain a `/`. |

Workload Details, first version. The view opens as a page or a drawer for one workload. The first version covers its error states and its refresh, which need only scripted data. All of these are in the cluster-independent flow, tagged `ui`.

| What it checks |
|---|
| Opening a workload from the table shows its name, kind, cluster and status chips. |
| A workload that does not exist shows "Workload not found", and a read that is denied shows "Access denied", each with a link back to the workloads. |
| A kind that the cluster does not serve shows "Kind not served" or "Discovery failed", and a kind with no Karta definition shows "No Karta definition". |
| A reference with an unsafe name or a namespace that is not allowed shows "Invalid workload reference" or "Namespace not allowed". |
| When a later read fails while the workload is shown, the last known state stays with a "Could not refresh" warning. |

Workload Details, deferred. These need pods or child objects, so they wait for the pod fixtures (13.1):

- The workload map: the tree of child objects the engine computes for a workload.
- The vitals: resource figures read from the pods.
- The YAML link and the header actions.
- The drawer mode, which depends on a Headlamp setting the tests do not toggle yet.
- Any Workload Details test in the cluster-backed flow.

The cluster-backed flow has the tests below.

| What it checks |
|---|
| The table lists every fixture workload of two clusters exactly once. |
| One fixture per main status shows its expected chip. This is a smoke check, because the full phase matrix is in the cluster-independent flow. |
| A cluster with the Karta CRD shows Origin and Ready for each of its three definitions, and each shows an Instances count above zero, so the status of its workloads is computed by a cluster-installed definition. A cluster without it shows the catalog banner. |
| The Instances count of each definition equals the real number of workloads of its kind. |
| A user whose RBAC cannot list one kind gets the same error alert as the cluster-independent failure test, which keeps the stub honest. |

### 8.3 Where Expected Values Come From

The expected values come from three places, depending on the flow:

- The set of rows a table must list is read from the shared fixture files and from `docs/catalog`, so editing a fixture changes the expectation with it.
- In the cluster-independent flow, the expected chip of each case sits in the scenario data next to the object that produces it.
- In the cluster-backed flow, the statuses and the Instances counts are typed in the specs. They are an independent oracle: if a status evaluation breaks, the expectation does not break with it.
- A few definition names are pinned (some listed, one experimental definition absent), so a wrong rule shared by the plugin and the test is still caught.

### 8.4 Reliability Rules

These rules keep the tests stable on a loaded host:

- Exact-list assertions poll, because rows arrive kind by kind and a slow cluster can answer late.
- Headlamp shows a "Try Again" page when a cluster is slow to answer its authentication probe. A user would press it, so the helper presses it, but at most three times. Each press is recorded as an annotation on the test, and a fourth press fails the test. This keeps a real regression from hiding behind retries.
- No test retries (`retries: 0`) and one worker, because the tests of a flow share its clusters or its stub.
- `kubectl` calls retry on transient timeouts, and the API server must answer `/readyz` before fixtures are applied.

### 8.5 Which Flow Runs When

The WASM replay tier (8.6) and the cluster-independent flow are the quick and stable checks, so they gate changes to the Karta Go code that goes into the WASM build. The tests of the cluster-independent flow carry one of two Playwright tags:

- `engine`: the result depends on how the plugin renders what the WASM engine returns for scripted objects. These tests check rendering, not the mapping of a kind.
- `ui`: the result depends on the plugin code only, such as the failure alerts and the filters.

| Change | Runs |
|---|---|
| `karta/sdk`, `docs/catalog` | replay suite (`make test-replay`) and WASM replay tier |
| `karta-wasm` | WASM replay tier and the UI `engine` tests |
| `headlamp-plugin` | both UI flows in full |

The cluster-backed flow does not run on a change that only touches the WASM source. A test belongs in the cluster-independent flow when its result depends on the engine output for scripted objects, and in the WASM replay tier when it checks the engine's mapping of a recorded workload. It belongs in the cluster-backed flow only when it needs real Kubernetes behavior. CI follows the practice of the repository's own e2e jobs:

- A change-detection step compares the pull request with its base with `git diff` on named paths, and the job runs only when something changed. The paths for the replay suite and the WASM replay tier are `karta/sdk`, `karta-wasm`, `docs/catalog` and `test/e2e/recorded_data`. The path for the `engine` tests is `karta-wasm`. The paths for both flows are `headlamp-plugin`.
- The cluster-backed job installs kind and kubectl with `helm/kind-action` in `install_only` mode, at the versions in `hack/e2e/global.env`.
- Each flow and the WASM replay tier has a make target, in the style of `e2e-up` and `test-replay`: `e2e-headlamp-independent`, `e2e-headlamp-backed` and `test-wasm-replay`.
- On failure the job uploads the kind logs and `.artifacts/`, and it always tears down.

The jobs themselves are defined later. This section fixes the rule they implement.

### 8.6 WASM Replay Tier

Today nothing runs the compiled `karta.wasm` against the catalog. The `karta-wasm` Go tests run the bindings natively, and the plugin's `karta.test.ts` mocks `WebAssembly.instantiateStreaming`. This tier closes that gap and is part of the gate in 8.5.

It is a Node test with no Headlamp and no browser:

1. It loads the built `karta.wasm` with `wasm_exec.js` and calls the same bindings the plugin calls.
2. For every recording under `test/e2e/recorded_data`, it takes the definition the recording names from `docs/catalog`, walks the recorded states, and asserts that the phases the engine returns include the recorded state. This is the assertion of the Go replay suite, so the two suites agree on what is expected.
3. It runs in seconds and covers every definition in the catalog, not three kinds.

The test lives with the plugin tests, not in `headlamp-plugin/e2e`, because it needs neither flow. It needs a small TypeScript reader for the recording format. If the reader proves costly, the Go replay suite can instead write the expected phases to a file that both suites read.

## 9. Technology Choices

| Concern | Choice | Version | Why |
|---|---|---|---|
| Language | TypeScript | 6.0.3, as the plugin | Same language and version as the plugin, so contributors need nothing new. The two are bumped together. |
| Test runner | Playwright Test | 1.65 | Refer to 9.1. |
| CLI runner | tsx | 4.x | Runs the TypeScript CLI without a build step. |
| Lint | ESLint, with the plugin's config | as the plugin | The same rules as the plugin, run with `--max-warnings 0`, so the tool's code is held to the same standard. |
| YAML | yaml | 2.x | Reads config and fixtures. |
| Clusters | kind | `KIND_VERSION` in `hack/e2e/global.env` | Refer to 5.2. |
| Kubernetes | `kindest/node` image | `KIND_NODE_IMAGE` in `hack/e2e/global.env` | The same pins as the repository's other e2e. The value is a version tag, not a digest, so the tag can resolve to a different image over time. |
| Headlamp | official container image, pinned by digest | v0.46.0 | The same artifact users run. |
| Browser | Chromium (Playwright) | bundled | One browser is enough for a plugin UI. |
| Stub API | Node `http` module | built in | No dependency, and one less thing to update. |
| Packages | npm workspaces | built in | Two flows and a shared package in one folder. |

All dependencies are development dependencies with MIT or Apache-2.0 licenses.

### 9.1 Playwright over Cypress

- Headlamp's own e2e suite uses Playwright, so the selectors, page-object style, and CI knowledge carry over.
- Playwright has auto-waiting locators, `expect.poll`, traces, and a reporter out of the box.
- Cypress would add a second browser-test stack with no gain for this plugin.

### 9.2 Prior Art

Public projects and this repository were compared:

- [Headlamp's own e2e tests](https://github.com/kubernetes-sigs/headlamp) use Playwright with page objects, mock the API with route interception, and poll with `expect.poll` and `toPass`. They never press the Try Again button in normal tests. This tool adopts the page objects and polling, and caps the Try Again presses.
- The repository's own e2e shell scripts clean up through traps and exit 130 or 143 on a signal. The tool follows the same exit codes.
- The repository's own e2e records real workloads on kind (`make record-e2e`) and replays them offline (`make test-replay`). This tool follows its kind pins, its `kind create cluster` shape and its CI practice.

Two public projects were also read for the split into flows:

- Headlamp's e2e tests keep one package and select a run by Playwright config file. Their README calls the specs that need no cluster cluster-independent. This tool uses one package per flow instead, so each flow has its own scripts and artifacts for CI.
- [Kiali's](https://github.com/kiali/kiali) Playwright suite selects runs with Playwright tags and projects, and has an offline suite that needs no live cluster. This tool tags tests as `engine` or `ui` for the same purpose.

No comparable project keeps a teardown state file, so that part of the design has no direct precedent.

### 9.3 Keeping the Pins Current

Each pin of the tool has an owner that keeps it current:

- The npm dependencies of `headlamp-plugin/e2e` (Playwright, tsx, yaml, TypeScript, ESLint) are covered by Renovate's npm manager, like the plugin's own, including the `headlamp-plugin npm` group. A Playwright bump moves the Chromium build with it.
- The Headlamp image version and digest in `config.yaml` match no existing Renovate manager, so the change that adds the tool also adds a custom regex manager to `renovate.json` with the docker datasource. The same applies to the Node image of the stub.
- The kind, kubectl and node image pins come from `hack/e2e/global.env`, which the repository already updates.
- The minimal CRD copies in `fixtures/base/crds` are not tracked by Renovate. A unit test in the shared package checks that each copy serves the group, version and kind of the catalog definitions the fixtures use, so a catalog change that moves a version fails offline.
- `check-updates.sh` reports upstream operator tags. This tool installs no operator, so it adds none.

## 10. Security and Robustness

The tool follows these rules:

- No credentials are committed. The generated kubeconfigs and certificates live under `.artifacts/`, which is gitignored and mode 0700.
- The Headlamp kubeconfig is mode 0644 inside that directory, because the container user must read it through a bind mount. The directory mode keeps other host users out.
- Programs run without a shell, so arguments are never parsed or expanded.
- Names from `config.yaml` are validated before they reach a Dockerfile or a command.
- The Headlamp image and the stub's Node image are pinned by digest. The kind node image is pinned by version tag only, as in the repository's other e2e (9), so it is the one image that can change without a change to the pin.
- The published Headlamp port binds to `127.0.0.1` only. The stub container is attached only to the flow's Docker network and publishes only its control port, on `127.0.0.1`. It holds no credential. Its scenario ports are reachable only by containers on that network, which are Headlamp and the stub, so the network, not a loopback binding, limits who can reach them.

## 11. Known Limits

The first version has these limits:

- Manual only. There is no CI job and no make target.
- A saturated host makes API servers slow. Headlamp then shows "Failed to get authentication information", and the control-plane containers can restart. Stop other clusters and run again. The tool warns when the host load is high.
- The stub can drift from the real API. One cluster-backed test checks the 403 shape, and the other stub behaviors have no check yet.
- The fixtures have no pods. Three kind clusters use more memory and start slower than simulated ones.
- The Linux bind-mount permission fix and the stub network setup (5.5) were not run on Linux.

## 12. Alternatives Considered

The table lists the alternatives that were weighed and why each was not chosen.

| Alternative | Why not |
|---|---|
| KWOK clusters | Light and fast, but nodes and pods are simulated, so later phases that need pods would test a simulation. |
| Only a stub API | Does not exercise real discovery, list, and watch. Kept as the cluster-independent flow next to the cluster-backed one. |
| Route interception in the browser instead of a stub API | Headlamp's backend would still try to reach a cluster. A stub keeps the real path from Headlamp to the plugin. |
| One package with a Playwright config per flow, as Headlamp does | Simpler to start, but "needs no cluster" would be a sentence in a README. Separate packages give each flow its own scripts and artifacts for CI. |
| Cypress | Refer to 9.1. |
| Shell scripts for setup | Harder to validate, test, and keep portable than a typed CLI. |
| One cluster with and without Karta in turn | Cannot test the multi-cluster cases, which are a main risk. |

## 13. Future Work

The next steps, in order, are:

1. Run the remaining tests per view (more filters, sorting, search, the refresh interval).
2. Add pods to the fixtures (13.1), and test the workload details page.
3. Add the make targets and a CI job for each flow and for the WASM replay tier, with the rules of 8.5 and the Playwright report as an artifact. The jobs also run the `tsc`, `lint` and `format:check` scripts of the tool.

### 13.1 Adding Pods to the Fixtures

Pods change the setup more than the tests. The steps are:

1. Cluster shape: set `clusters.workers` to 2 so pods do not share a node with the API server. The specs never read the node count, so nothing else changes.
2. Pod fixtures: kind runs a real kubelet, so pod status is computed and cannot be applied through the status subresource. Each fixture pod has to reach the state a test expects: Running, Failed or Completed.
3. Images: the placeholder images under `ghcr.io/example` cannot be pulled. Pod fixtures need small real images, loaded into kind before the run so it needs no network. The helpers `preload_image` and `build_and_load_image` in `hack/e2e/operators/_common.sh` do this.
4. Waiting: `up` waits until every fixture pod reaches its target state, so a test never sees a transitional state. The wait is in the fixture step, not in each test.
5. Expected statuses: workloads that now have pods can show different phases, so the typed expectations in the cluster-backed specs are revisited.
6. Cluster-independent flow: pods are more scripted objects, taken from scenario data, and the engine tests gain cases.
