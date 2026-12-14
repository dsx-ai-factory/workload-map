<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Headlamp Plugin UI e2e Tests - Design Doc

Status: draft for review. The tool described here is planned and will live in `headlamp-plugin/e2e`.

## 1. Context and background

The Karta Headlamp plugin adds a Workloads view, a Definitions view and a Workload Details view to Headlamp. The plugin has unit tests, but they mock the Headlamp hooks. A change can pass every unit test and still break what a user sees: a column, a filter, a status, a row count, or the way several clusters are combined.

This document proposes a UI e2e tool that runs the built plugin in a real Headlamp and drives it in a browser the way a user does. It has two flows that differ in where the data comes from: one serves scripted data from a stub API and needs no cluster, the other uses real kind clusters. The aim is that every refactor or dependency update of the plugin can be checked for UI breaks before it is merged.

The Karta engine runs in the plugin as WASM built from the Go code. A change to that code can break what the plugin shows, so it has to be checked on every change. That needs a flow that is quick and stable. Real clusters are slower and can be flaky on a loaded host, so they cannot gate each engine change. This is why there are two flows.

The first version is manual. It has no CI job and no make target. Section 8.5 defines which flow must run on which kind of change, so CI can be wired later (section 13).

## 2. Goals and non-goals

Goals:

- Run the real, built plugin in a real Headlamp, not a mock of it.
- Cover the Workloads and Definitions views for one cluster and for several clusters, and the error states of the Workload Details view.
- Cover a cluster with Karta installed and a cluster without it.
- Check the status the WASM engine computes for every phase, quickly and without a cluster, so a change to the Go code can be checked on every change.
- Cover failures a real cluster cannot produce on demand: a forbidden kind, an unreachable cluster, a stalled cluster, a missing engine.
- Cover the filters, the columns, the statuses, and the empty states.
- In the cluster-backed flow, create the clusters at the start and delete them at the end, and delete nothing the tool did not create.
- Keep cluster names, fixtures and scenario data in files, not hard-coded in a test.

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

## 4. Proposed design, high level

The tool is an npm workspace with two flows and a shared package. Both flows run the same built plugin in the same Headlamp image and drive it with the same page objects. They differ in what Headlamp reads.

| Flow | Package | Data comes from | Needs | Script |
|---|---|---|---|---|
| Cluster-independent | `cluster-independent` | A stub API that serves scripted objects | Docker | `npm run test:independent` |
| Cluster-backed | `cluster-backed` | Real kind clusters | Docker, kind, kubectl | `npm run test:backed` |

Each flow has its own CLI (`up`, `down`), its own Playwright config and its own `.artifacts/` directory. The two can run at the same time, on different ports, and can be scheduled apart in CI.

Each flow has two parts:

- A CLI orchestrator that builds the plugin, prepares the data source, and starts Headlamp.
- A Playwright test suite that opens the Headlamp the CLI started and checks the two views.

Cluster-independent flow:

```
npm run up
  |
  +-- build the plugin (dist) and the Headlamp image
  +-- start the stub API, one port per scripted cluster
  +-- start Headlamp (container) with a kubeconfig whose contexts point at the stub
  +-- write .artifacts/env.json (Headlamp address, stub control address, cluster names)

npm test
  |
  +-- each test loads a scenario into the stub, opens Headlamp, and checks a view

npm run down
  |
  +-- stop the container and the stub
```

Cluster-backed flow:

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
| `karta-ui-karta` | installed, with one Karta CR | 4 JobSets, 2 LeaderWorkerSets, 1 RayCluster, 1 Deployment | The Karta path: Origin and Ready columns, cluster-installed definitions. |
| `karta-ui-plain` | not installed | 3 JobSets, 2 RayClusters | The embedded-catalog path, and a second cluster for the multi-cluster cases. |
| `karta-ui-empty` | not installed | none | The empty states. |

Each cluster gets the same minimal CRDs (JobSet, LeaderWorkerSet, RayCluster) so the workload kinds are served. No controller runs for these kinds, so the status a fixture applies stays as applied. The CRDs keep unknown fields and have a status subresource, so a fixture can carry a realistic spec and a status.

The tool pins nothing itself. It reads `KIND_VERSION`, `KIND_NODE_IMAGE` and `KUBECTL_VERSION` from `hack/e2e/global.env`, the same pins the repository's other e2e use, so there is one place to update. The node image sets the Kubernetes version, so it does not float with the `kind` binary.

### 5.2 Why kind

Three options were weighed:

| Option | Real API server | Pods | Cost | Verdict |
|---|---|---|---|---|
| Mocked API (route interception) | no | no | lowest | Right for exact error control. Planned as a later tier. |
| KWOK | yes | simulated | light | Fast to start, but nodes and pods are simulated, so a later phase with pods would test a simulation. |
| kind | yes | real | heavier | Chosen. Real discovery, list and watch, a real kubelet, and the tool the repository's other e2e scripts already use. |

Pods are needed in later phases, and kind runs them for real, so no simulation or node annotation is involved.

### 5.3 Fixtures

Fixtures live in `packages/shared/src/fixtures/`, one directory per member plus a shared `base/`. Both flows use them: the cluster-backed flow applies them with `kubectl`, and the cluster-independent flow serves the same objects from the stub, so a row means the same in both:

```
fixtures/
  base/     crds/{jobset,leaderworkerset,raycluster}.yaml
  karta/    namespaces, JobSets, LeaderWorkerSets, RayCluster, Deployment
  plain/    namespaces, JobSets, RayClusters
  empty/    one namespace
```

The workloads are chosen to produce every status the views must show. Each name belongs to exactly one cluster, so the karta cluster has 8 workloads and the plain cluster has 5:

| Workload | Kind | Cluster | Status it must show |
|---|---|---|---|
| train-running | JobSet | karta | Running |
| train-failed | JobSet | karta | Failed |
| train-done | JobSet | karta | Completed |
| train-mixed | JobSet | karta | Initializing and Running together |
| serve-available | LeaderWorkerSet | karta | Running |
| serve-progressing | LeaderWorkerSet | karta | Initializing |
| ray-main | RayCluster | karta | Running |
| web | Deployment | karta | Running |
| batch-running | JobSet | plain | Running |
| batch-failed | JobSet | plain | Failed |
| batch-unavailable | JobSet | plain | Unavailable (its status cannot be evaluated) |
| ray-ready | RayCluster | plain | Running |
| ray-broken | RayCluster | plain | Failed |

The empty cluster has no workloads. The table gives these Instances counts: JobSet 4 on karta and 3 on plain, LeaderWorkerSet 2 on karta, RayCluster 1 on karta and 2 on plain, Deployment 1 on karta.

Only an object without a controller owner reference is a row in the Workloads table, so no fixture has one. Fixtures are applied with server-side apply, and the status is applied separately through the status subresource. The Deployment is the one built-in workload: kind runs the real controllers, so its status is computed by the Deployment controller and not applied, and the expected status of `web` has to follow from that. Image names are placeholders under `ghcr.io/example`.

### 5.4 Headlamp

Headlamp runs as a container from the official image, pinned by digest (`v0.46.0`). The tool builds a thin image on top of it that copies `headlamp-plugin/dist` and `package.json` into `/headlamp/plugins/karta/`. This is the same layout a deployed Headlamp uses, so the plugin loads the way it does for a user.

The image is the same in both flows. The kubeconfig below is the cluster-backed one. In the cluster-independent flow, each context points at a stub port with a plain `http://` server and no credentials (5.5).

One kubeconfig serves all clusters. It is built from `kind get kubeconfig --internal` of each cluster, with:

- the container joined to the `kind` Docker network, so it reaches each API server by its control-plane container name (`<cluster>-control-plane:6443`), which is in the server certificate;
- the certificate authority kept, so Headlamp verifies the API server and nothing is disabled;
- one context per cluster, named after the cluster, because Headlamp names a cluster after its context.

The container publishes `127.0.0.1` on a random port. A restart (`reload`) reuses the same port, so the address in `env.json` stays valid.

### 5.5 Stub API

The stub is a small Node HTTP server in `cluster-independent/src/stub-api`. It needs no dependency beyond Node. It listens on `127.0.0.1`, one port per scripted cluster. The Headlamp container reaches it through `host.docker.internal`.

It serves what the plugin and Headlamp ask for:

- discovery: `/api`, `/api/v1`, `/apis` and `/apis/<group>/<version>`;
- lists of each workload kind, cluster-wide and per namespace, and the watch form, which stays open and sends the initial objects;
- the Karta CRD, the Karta list, and the CRD list;
- `SelfSubjectAccessReview`, answered from the scenario;
- namespaces, and the version and health endpoints Headlamp calls on start.

A request the stub does not know is logged and answered with 404, so a missing endpoint shows up on the first run. The final list is settled while the first version is built.

### 5.6 Scenarios

A scenario is a data file. It says which clusters exist, which kinds each serves, which objects each list returns, and how each kind behaves: normal, 403, 500, delayed, or absent. The objects come from the shared fixtures (5.3), from the recorded states in `test/e2e/recorded_data`, and from per-scenario overrides. The recordings are YAML files with a list of `STATE` events, each holding a real object with its status, saved from real workloads on kind. A test loads a scenario into the running stub through a control endpoint before it opens Headlamp. The statuses are plain data, so adding a case to the status matrix means adding a row.

## 6. Tool layout

```
headlamp-plugin/e2e/
  README.md
  package.json                  private npm workspace; scripts: test:independent, test:backed, tsc, format, format:check
  tsconfig.base.json
  packages/
    shared/                     @karta-e2e/shared: no tests, no CLI
      src/
        headlamp/               build the plugin and the image, start, wait for and stop the container
        pages/                  app.ts, table.ts (page objects)
        expected/               catalog reader and phase expectations
        fixtures/               the workload YAML used by both flows (see 5.3)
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

Each flow's package has its own `up`, `down` and `test` scripts. The root scripts `test:independent` and `test:backed` run one flow. The packages depend on `shared` and never on each other.

### 6.1 config.yaml (cluster-backed)

```yaml
clusters:
  prefix: karta-ui
  workers: 0
  members:
    karta: { karta: true, fixtures: karta, kartaCRs: [docs/catalog/batch-job-v1.yaml] }
    plain: { karta: false, fixtures: plain }
    empty: { karta: false, fixtures: empty }
headlamp:
  image: ghcr.io/headlamp-k8s/headlamp
  version: v0.46.0
  digest: sha256:...
```

`workers` is the number of worker nodes in each cluster. It is 0 while the fixtures have no pods. Adding pods can raise it to 2, the shape of the repository's own e2e, with no change to the tests (13.1). The kind and kubectl versions and the node image are not in this file. They come from `hack/e2e/global.env` (5.1). Every name is validated against a strict pattern when the file is loaded, because names reach docker arguments and a Dockerfile. The digest must be a sha256.

## 7. Lifecycle of the cluster-backed flow

### 7.1 up

1. Preflight. Refuse to start if a state file exists, Docker is not running, `kind` is not the version pinned in `global.env`, `kubectl` is missing, or a cluster, container, or image tag with a target name already exists. Print a warning when the host load is high.
2. Build the plugin (`make karta-wasm`, then `npm run build`), unless `--skip-build`.
3. For each member, one at a time: record it in the state file, create the cluster with `kind create cluster --name <cluster> --image $KIND_NODE_IMAGE`, wait for the nodes to be Ready and for `/readyz`, apply the fixtures.
4. Build the Headlamp image, write the kubeconfig, start the container, wait until Headlamp serves every cluster and has loaded the plugin.
5. Write `env.json`.

Clusters are created one at a time, to keep the load on the host low (section 11).

Each resource is recorded in the state file before it is created, so a create that is interrupted is still cleaned up.

### 7.2 down and failure handling

`down` reads only the state file and deletes the container, the clusters, and the image it lists, then the generated files. It never matches by name, so a cluster of the developer is never touched.

- If `up` fails, it removes what it created, unless `--keep` is given.
- On SIGINT or SIGTERM, `up` stops the step that is running, removes what it created, and exits with 130 or 143. A second signal exits at once.
- If a deletion fails, the state file is kept so `down` can be run again.
- On failure, `up` exports the kind logs of its clusters into `.artifacts/` (`kind export logs`), so CI can upload them.
- The state file is written atomically, so a crash never leaves a half-written file.
- An unknown option is an error, so a typo of `--keep` cannot delete a setup the developer wanted to keep.

### 7.3 reload

After a plugin change, `reload` rebuilds the plugin and the image and replaces only the Headlamp container, on the same port. The clusters and fixtures stay. The running Headlamp is replaced only after the build succeeds.

### 7.4 Lifecycle of the cluster-independent flow

`up` builds the plugin and the image, starts the stub, starts the Headlamp container, waits until Headlamp serves every scripted cluster and has loaded the plugin, and writes `env.json`. `down` stops the container and the stub. The flow records what it started in a state file, so `down` stops exactly that and never matches by name. There are no clusters to create, so a failed `up` only removes the container and the stub. The signal rules of 7.2 apply.

## 8. Tests

### 8.1 How a test works

Each test starts in a fresh browser context and selects the clusters it needs through Headlamp's own chooser: connect each cluster on the Home page, tick it, and click View Clusters. Then it opens a view and reads the table the way a user sees it, page by page (the tables show 15 rows at a time).

A page object per concern keeps the specs readable: `HeadlampApp` for selection and navigation, `Table` for headers, rows, pagination, and filters.

### 8.2 Test list

Cluster-independent flow. The tag says when the test must run (8.5).

| Tag | What it checks |
|---|---|
| engine | A status matrix: one scripted object per phase (all nine phases) shows the expected chip. Adding a case is adding a data row. |
| engine | A workload that matches several phases shows several chips in severity order. A workload with no mapping shows Undefined, with or without the definition link. |
| engine | Every catalog definition, given the recorded states of its flows, yields a row of its kind with a phase chip. |
| engine | The WASM engine failing to load shows the full-page error with a retry. |
| ui | A kind that returns 403 or 500 and a kind with zero instances look different. An unreachable cluster keeps the rows of the other cluster. The operator hint shows only for a definition that is not Ready. |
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

Cluster-backed flow.

| What it checks |
|---|
| The table lists every fixture workload of two clusters exactly once. |
| One fixture per main status shows its expected chip. This is a smoke check, because the full matrix is in the cluster-independent flow. |
| A cluster with the Karta CRD shows Origin and Ready for its definition. A cluster without it shows the catalog banner. |
| The Instances count of each definition equals the real number of workloads of its kind. |
| Applying, patching and deleting a workload with `kubectl` while the page is open updates its row without a reload. |
| A user whose RBAC cannot list one kind gets the same error alert as the cluster-independent failure test, which keeps the stub honest. |

### 8.3 Where expected values come from

- The set of rows a table must list is read from the shared fixture files and from `docs/catalog`, so editing a fixture changes the expectation with it.
- In the cluster-independent flow, the expected chip of each case sits in the scenario data next to the object that produces it.
- In the cluster-backed flow, the statuses and the Instances counts are typed in the specs. They are an independent oracle: if a status evaluation breaks, the expectation does not break with it.
- A few definition names are pinned (some listed, one experimental definition absent), so a wrong rule shared by the plugin and the test is still caught.

### 8.4 Reliability rules

- Exact-list assertions poll, because rows arrive kind by kind and a slow cluster can answer late.
- Headlamp shows a "Try Again" page when a cluster is slow to answer its authentication probe. A user would press it, so the helper presses it, but at most three times. Each press is recorded as an annotation on the test, and a fourth press fails the test. This keeps a real regression from hiding behind retries.
- No test retries (`retries: 0`) and one worker, because the tests of a flow share its clusters or its stub.
- `kubectl` calls retry on transient timeouts, and the API server must answer `/readyz` before fixtures are applied.

### 8.5 Which flow runs when

The cluster-independent flow is the quick and stable one, so it gates changes to the Karta Go code that goes into the WASM build. Its tests carry one of two Playwright tags:

- `engine`: the result depends on what the WASM engine computes for scripted objects.
- `ui`: the result depends on the plugin code only, such as the failure alerts and the filters.

| Change | Runs |
|---|---|
| Karta Go code that goes into the WASM build | cluster-independent, `engine` tests |
| Anything under `headlamp-plugin` | both flows, in full |

The cluster-backed flow does not run on a change that only touches the WASM source. A test belongs in the cluster-independent flow when its result depends on the engine output for scripted objects. It belongs in the cluster-backed flow only when it needs real Kubernetes behavior. CI follows the practice of the repository's own e2e jobs:

- A change-detection step compares the pull request with its base with `git diff` on named paths, and the job runs only when something changed. The paths for the engine tests are `karta/sdk`, `karta-wasm` and `docs/catalog`. The paths for both flows are `headlamp-plugin`.
- The cluster-backed job installs kind and kubectl with `helm/kind-action` in `install_only` mode, at the versions in `hack/e2e/global.env`.
- Each flow has a make target, in the style of `e2e-up` and `test-replay`: `e2e-headlamp-independent` and `e2e-headlamp-backed`.
- On failure the job uploads the kind logs and `.artifacts/`, and it always tears down.

The jobs themselves are defined later. This section fixes the rule they implement.

## 9. Technology choices

| Concern | Choice | Version | Why |
|---|---|---|---|
| Language | TypeScript | 7.x | Same language as the plugin, so contributors need nothing new. |
| Test runner | Playwright Test | 1.65 | See 9.1. |
| CLI runner | tsx | 4.x | Runs the TypeScript CLI without a build step. |
| YAML | yaml | 2.x | Reads config and fixtures. |
| Clusters | kind | `KIND_VERSION` in `hack/e2e/global.env` | See 5.2. |
| Kubernetes | `kindest/node` image | `KIND_NODE_IMAGE` in `hack/e2e/global.env` | Reproducible runs, and the same pins as the repository's other e2e. |
| Headlamp | official container image, pinned by digest | v0.46.0 | The same artifact users run. |
| Browser | Chromium (Playwright) | bundled | One browser is enough for a plugin UI. |
| Stub API | Node `http` module | built in | No dependency, and one less thing to update. |
| Packages | npm workspaces | built in | Two flows and a shared package in one folder. |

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
- The repository's own e2e records real workloads on kind (`make record-e2e`) and replays them offline (`make test-replay`). This tool follows its kind pins, its `kind create cluster` shape and its CI practice, and the stub serves the recorded states.

Two public projects were read on GitHub for the split into flows:

- Headlamp's own e2e tests keep one package and select a run by Playwright config file. Their README calls the specs that need no cluster cluster-independent. This tool uses one package per flow instead, so each flow has its own scripts and artifacts for CI.
- Kiali's Playwright suite selects runs with Playwright tags and projects, and has an offline suite that needs no live cluster. This tool tags tests as `engine` or `ui` for the same purpose.

No comparable project keeps a teardown state file, so that part of the design has no direct precedent.

## 10. Security and robustness

- No credentials are committed. The generated kubeconfigs and certificates live under `.artifacts/`, which is gitignored and mode 0700.
- The Headlamp kubeconfig is mode 0644 inside that directory, because the container user must read it through a bind mount. The directory mode keeps other host users out.
- Programs run without a shell, so arguments are never parsed or expanded.
- Names from `config.yaml` are validated before they reach a Dockerfile or a command.
- The Headlamp image is pinned by digest. Nothing downloads and runs unpinned code.
- The published port binds to `127.0.0.1` only. The stub binds to `127.0.0.1` too and holds no credential.

## 11. Known limits

- Manual only. There is no CI job and no make target.
- A saturated host makes API servers slow. Headlamp then shows "Failed to get authentication information", and the control-plane containers can restart. Stop other clusters and run again. The tool warns when the host load is high.
- The stub can drift from the real API. One cluster-backed test checks the 403 shape, and the other stub behaviors have no check yet.
- The fixtures have no pods. Three kind clusters use more memory and start slower than simulated ones.
- The Linux bind-mount permission fix was not run on Linux.

## 12. Alternatives considered

| Alternative | Why not |
|---|---|
| KWOK clusters | Light and fast, but nodes and pods are simulated, so later phases that need pods would test a simulation. |
| Only a stub API | Does not exercise real discovery, list, and watch. Kept as the cluster-independent flow next to the cluster-backed one. |
| Route interception in the browser instead of a stub API | Headlamp's backend would still try to reach a cluster. A stub keeps the real path from Headlamp to the plugin. |
| One package with a Playwright config per flow, as Headlamp does | Simpler to start, but "needs no cluster" would be a sentence in a README. Separate packages give each flow its own scripts and artifacts for CI. |
| Cypress | See 9.1. |
| Shell scripts for setup | Harder to validate, test, and keep portable than a typed CLI. |
| One cluster with and without Karta in turn | Cannot test the multi-cluster cases, which are a main risk. |

## 13. Future work

1. Run the remaining tests per view (more filters, sorting, search, the refresh interval).
2. Add pods to the fixtures (13.1), and test the workload details page.
3. Add the make targets and a CI job for each flow, with the rules of 8.5 and the Playwright report as an artifact.
4. Add lint to the plugin checks for `e2e/`, or its own lint job.

### 13.1 Adding pods to the fixtures

Pods change the setup more than the tests. The steps:

1. Cluster shape: set `clusters.workers` to 2 so pods do not share a node with the API server. The specs never read the node count, so nothing else changes.
2. Pod fixtures: kind runs a real kubelet, so pod status is computed and cannot be applied through the status subresource. Each fixture pod has to reach the state a test expects: Running, Failed or Completed.
3. Images: the placeholder images under `ghcr.io/example` cannot be pulled. Pod fixtures need small real images, loaded into kind before the run so it needs no network. The helpers `preload_image` and `build_and_load_image` in `hack/e2e/operators/_common.sh` do this.
4. Waiting: `up` waits until every fixture pod reaches its target state, so a test never sees a transitional state. The wait is in the fixture step, not in each test.
5. Expected statuses: workloads that now have pods can show different phases, so the typed expectations in the cluster-backed specs are revisited.
6. Cluster-independent flow: pods are more scripted objects, taken from the recorded states or from scenario data, and the engine tests gain cases.

The `web` Deployment in the fixtures already meets steps 2 to 4, because the Deployment controller creates a real pod from its image.

## 14. Open questions

| Question | Owner | Decision |
|---|---|---|
| The catalog test serves the recorded states of `test/e2e/recorded_data` through the stub. Where does the expected phase of each state come from? The recordings hold states, and the flows declare their expectations in Go. Reuse those, or review the engine output once and keep it as data? | Reviewers | Open |
| In the cluster-backed fixtures, kind runs the real controllers, so the status of the `web` Deployment is computed. Which image and replicas does it use, and what status is expected? | Reviewers | Open |
| How does the stub serve a missing or broken WASM asset for the engine-load test: a scenario switch, or a separate Headlamp image? | Reviewers | Open |
| The cluster-backed live-update test changes objects with `kubectl` while a test runs. Is that allowed in the first version? | Reviewers | Open |
