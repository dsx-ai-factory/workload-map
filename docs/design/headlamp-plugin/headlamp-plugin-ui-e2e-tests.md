<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Headlamp Plugin UI e2e Tests - Design Doc

The tool described here lives in `headlamp-plugin/e2e`. It is merged in parts: the shared package first, then each flow. Until a part is merged, the paths, make targets, and CI steps of that part do not exist yet on the main branch. The WASM replay tier (8.6) and its CI job are already in place.

## 1. Context and Background

The Headlamp plugin of Workload Map (the plugin `workload-map`, shown as Workload Map in the Headlamp sidebar) adds a Workloads view, a Definitions view, and a Workload Details view to Headlamp. The plugin has unit tests, but they mock the Headlamp hooks. A change can pass every unit test and still break what a user sees: a column, a filter, a status, a row count, or the way several clusters are combined.

This document proposes a UI end-to-end (e2e) tool that runs the built plugin in a real Headlamp and drives it in a browser the way a user does. It has two flows that differ in where the data comes from: one serves scripted data from a stub API and needs no cluster, the other uses real kind clusters. The aim is that every refactor or dependency update of the plugin can be checked for UI breaks before it is merged.

The Workload Map engine runs in the plugin as WebAssembly (WASM) built from the Go code. A change to that code can break what the plugin shows, so it has to be checked on every change. That needs a flow that is quick and stable. Real clusters are slower and can be flaky on a loaded host, so they cannot gate each engine change. This is why there are two flows.

`make test-replay` already proves, offline, that the engine reads the recorded state of every catalog definition that has a recording. It runs the Go code natively, so it does not cover the compiled `karta.wasm` or the way the plugin shows the engine's output. This tool covers that boundary in two parts. A WASM replay tier (8.6) runs the same recordings through the built `karta.wasm` in Node, with no Headlamp and no browser. The browser flows check only that the plugin renders what the engine returns. Engine correctness is proved by the replay suite and the WASM replay tier, never by the browser.

Both UI flows run in CI on every change under `headlamp-plugin` (8.5). Section 8.5 also defines which flow must run on the other kinds of change. Those jobs come later (section 13). The WASM replay tier runs in its own CI job on every change.

## 2. Goals and Non-Goals

The goals are:

- Run the real, built plugin in a real Headlamp, not a mock of it.
- Cover the Workloads and Definitions views for one cluster and for several clusters.
- Cover the Workload Details view: its header (name, namespace, kind, definition, native resource link, and Back), its status chips and how they follow a change, its error states, and its refresh.
- Cover a cluster with the Karta CRD installed and a cluster without it.
- Check that the plugin renders every phase the WASM engine returns, quickly and without a cluster: one object per phase, several chips in severity order, and Undefined with and without the definition link. These tests do not check engine correctness. That stays with the replay suite and the WASM replay tier.
- Run every catalog definition that has a recording through the built `karta.wasm`, without a browser, so a change to the Go code or to `docs/catalog` is checked on every change (8.6).
- Cover failures a real cluster cannot produce on demand: a forbidden kind, an unreachable cluster, a stalled cluster.
- Cover the filters, the columns, the statuses, and the empty states.
- In the cluster-backed flow, create the clusters at the start and delete them at the end, and delete nothing the tool did not create.
- Keep cluster names, manifests, and scenario data in files, not hard-coded in a test. The one exception is the independent expectations of the cluster-backed flow, which are typed in its specs on purpose (8.3).
- Check the tool's own code with type check, lint, and format check from the first version.
- Run both UI flows and the tool's checks in CI on every change under `headlamp-plugin`.

The non-goals for this version are:

- CI jobs for the paths of 8.5 other than `headlamp-plugin`.
- Pods in the manifests, and the Workload Details tests that need pods or child objects (8.2, deferred cases).
- Visual regression (screenshot comparison).

## 3. Glossary

The following terms have a fixed meaning in this document.

| Term | Definition |
|---|---|
| kind | Kubernetes IN Docker. It runs a real cluster, with a real kubelet, in one Docker container per node. |
| Node image | The `kindest/node` image that sets the Kubernetes version of a kind cluster. |
| Manifest | A Kubernetes object in YAML that the tool applies to a cluster, or serves from the stub, so the tests have workloads to look at. |
| Fixture | Only a Playwright fixture: what `test.extend` adds to a test, such as the stub client. The YAML objects are manifests, never fixtures. |
| Member | One cluster the tool creates, defined in the `config.yaml` of its flow. |
| State file | `.artifacts/state.json`. It lists everything the tool created and is the only input of teardown. |
| Page object | A class that wraps one part of the UI, such as a table, so a test reads as a user flow. |
| Flow | One of the two ways to run the tests: cluster-independent or cluster-backed. Each is its own package. |
| Stub API | A small local server that answers Kubernetes API requests from scripted data. It is the data source of the cluster-independent flow. |
| Scenario | A data file that tells the stub which objects to serve for each cluster and how each kind behaves. |
| Engine | The Workload Map Go code, built to WASM as `karta-wasm`, that maps a workload to phases inside the plugin. |
| Phase | One of the nine statuses the engine returns: Failed, Degraded, Suspending, Resuming, Suspended, Initializing, Running, Completed, and Undefined. |
| Unavailable | The label the plugin shows when evaluating the status of a workload returns an error. It is not a phase. |
| Replay suite | `make test-replay`, which runs recorded cluster state through the engine offline, natively. |
| WASM replay tier | A Node test that runs the same recordings through the built `karta.wasm` (8.6). |
| Karta CR | A Karta custom resource (CR) that defines how one workload kind maps to phases. A catalog definition is a Karta CR that ships in `docs/catalog`. |
| Pin | An exact version and digest of an image or a tool. |

## 4. Proposed Design, High Level

The tool is an npm workspace with two flows and a shared package. Both flows run the same built plugin in the same Headlamp image and drive it with the same page objects. They differ in what Headlamp reads.

| Flow | Package | Data comes from | Needs | Test script (root) |
|---|---|---|---|---|
| Cluster-independent | `cluster-independent` | A stub API that serves scripted objects | Docker | `npm run test:independent` |
| Cluster-backed | `cluster-backed` | Real kind clusters | Docker, kind, kubectl | `npm run test:backed` |

Each flow has its own command-line interface (CLI) with `up` and `down`, run as `npm -w @karta-e2e/<flow> run up` and `run down` (section 6), its own Playwright config, and its own `.artifacts/` directory. The two can run at the same time and can be scheduled apart in CI. Every container, image, and network a flow creates is named with a per-run suffix taken from its state file, and every published port, including the stub control port, is a random port on `127.0.0.1`. Two runs of the cluster-independent flow from two worktrees therefore do not collide. The cluster-backed flow names its kind clusters `<prefix>-<member>` with no run suffix (5.1), so it allows one run per host, and the preflight of 7.1 refuses a second run.

Each flow has two parts:

- A CLI orchestrator that builds the plugin, prepares the data source, and starts Headlamp.
- A Playwright test suite that opens the Headlamp the CLI started and checks the two views.

The cluster-independent flow runs these steps:

```
npm -w @karta-e2e/cluster-independent run up
  |
  +-- build the plugin (dist) and the Headlamp image
  +-- create a Docker network and start the stub API container on it, one port per scripted cluster
  +-- start Headlamp (container) on the same network, with a kubeconfig whose contexts point at the stub
  +-- write .artifacts/env.json (Headlamp address, stub control address, cluster names)

npm run test:independent
  |
  +-- each test loads a scenario into the stub, opens Headlamp, and checks a view

npm -w @karta-e2e/cluster-independent run down
  |
  +-- stop the containers and remove the network
```

The cluster-backed flow runs these steps:

```
npm -w @karta-e2e/cluster-backed run up
  |
  +-- build the plugin (dist) and the Headlamp image
  +-- create kind clusters, one at a time, and apply manifests
  +-- start Headlamp (container) with a kubeconfig that names every cluster
  +-- write .artifacts/env.json (Headlamp address, cluster names)

npm run test:backed
  |
  +-- Playwright reads env.json, opens Headlamp in Chromium
  +-- each test opens the clusters it needs and checks a view

npm -w @karta-e2e/cluster-backed run down
  |
  +-- delete exactly what state.json lists
```

A flow's CLI and its tests meet in two files: what to create (`config.yaml` or the scenarios) and `.artifacts/env.json` (what was created). Both flows also read the image versions in `packages/shared/image-versions.yaml` (9.3). The tests reuse a few modules of the CLI side to read those files and find them: `cli/names.ts` for the artifact paths, and `environment/env-file.ts` and `run-state.ts` to read `env.json`. The cluster-backed status test also applies a status with `cluster/apply-manifests.ts`, through the private kubeconfig of its cluster. No test creates or removes an environment.

## 5. Environment

Sections 5.1 and 5.2 describe the cluster-backed flow. The manifests in 5.3 and the Headlamp image in 5.4 are used by both flows. Sections 5.5 and 5.6 describe the stub API of the cluster-independent flow.

### 5.1 Clusters

The tool creates four kind clusters, named `<prefix>-<member>`. Each has one control-plane node and no workers, set by `clusters.workers` in `config.yaml` (6.1). The kind config of the repository's own e2e adds two workers because its suite runs real operators. These clusters only serve objects, so one node is enough:

| Cluster | Karta CRD | Workloads | Purpose |
|---|---|---|---|
| `karta-ui-karta` | installed, with a Karta CR for each of the three kinds | 4 JobSets, 2 LeaderWorkerSets, 1 RayCluster | The Karta path: Origin and Ready columns, cluster-installed definitions. |
| `karta-ui-plain` | not installed | 3 JobSets, 2 RayClusters | The embedded-catalog path, and a second cluster for the multi-cluster cases. |
| `karta-ui-empty` | not installed | none | The empty states. |
| `karta-ui-bulk` | not installed | 188 generated JobSets | The pagination, the filters, and the Cluster column. Its Headlamp context is `team/karta-ui-bulk`, so a cluster name holds a `/`. |

Each cluster gets the same minimal custom resource definitions (CRDs) for JobSet, LeaderWorkerSet, and RayCluster, so the workload kinds are served. No controller runs for these kinds, so the status a manifest applies stays as applied. The CRDs keep unknown fields and have a status subresource, so a manifest can carry a realistic spec and a status.

The `karta` cluster also gets the Karta CRD, applied from `charts/karta/crds/run.ai_kartas.yaml` and not copied, so it always matches the chart. No operator runs, so no Ready condition would ever appear. The tool applies one through the status subresource of the Karta CRs that need one, as it does for workload statuses (5.3).

The tool pins none of these versions itself. It uses `KIND_VERSION`, `KIND_NODE_IMAGE`, and `KUBECTL_VERSION` from `hack/e2e/global.env`, the same pins the repository's other e2e use, so there is one place to update. The file is a shell file with `${VAR:-default}` expansions, so the tool reads it with one fixed `bash` command that sources the file and prints the three values, as the CI workflow does. This is the single exception to the no-shell rule (10). An exported variable overrides the file, as in the other e2e scripts, and `up` prints the values it uses. The node image sets the Kubernetes version, so it does not float with the `kind` binary.

### 5.2 Why Kind

Three options were weighed:

| Option | Real API server | Pods | Cost | Verdict |
|---|---|---|---|---|
| Mocked API (route interception) | no | no | lowest | Not used. The stub API of the cluster-independent flow gives the same error control and keeps the real path from Headlamp to the plugin (section 12). |
| KWOK | yes | simulated | light | Fast to start, but nodes and pods are simulated, so a later phase with pods would test a simulation. |
| kind | yes | real | heavier | Chosen. Real discovery, list and watch, a real kubelet, and the tool the repository's other e2e scripts already use. |

A later phase with pods needs a real kubelet, and kind provides one.

### 5.3 Manifests

Manifests live in `packages/shared/manifests/`, one directory per member plus a shared `base/`. Both flows use them: the cluster-backed flow applies them with `kubectl`, and the cluster-independent flow serves the same objects from the stub, so a row means the same in both:

```
manifests/
  base/     crds/{jobset,leaderworkerset,raycluster}.yaml
  karta/    namespaces, JobSets, LeaderWorkerSets, RayCluster, and the Ready conditions of the Karta CRs
  plain/    namespaces, JobSets, RayClusters
  empty/    one namespace
  bulk/     one namespace; its JobSets are generated from config.yaml as copies of train-running
```

The workloads are chosen to produce five statuses: Running, Failed, Completed, Initializing, and Unavailable. The cluster-independent `engine` tests cover the full phase matrix (8.2). Each name belongs to exactly one cluster, so the karta cluster has 7 workloads and the plain cluster has 5:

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
| batch-unavailable | JobSet | plain | Unavailable (the engine returns an error for its status) |
| ray-ready | RayCluster | plain | Running |
| ray-broken | RayCluster | plain | Failed |

The empty cluster has no workloads. The bulk cluster has 188 Running JobSets, so the karta, plain, and bulk clusters hold 200 manifest workloads together. The table also lists the Deployments kind runs in `kube-system` and `local-path-storage`, which the specs leave out. The table gives these Instances counts: JobSet 4 on karta and 3 on plain, LeaderWorkerSet 2 on karta, and RayCluster 1 on karta and 2 on plain.

The plugin reads Ready from the `Ready` condition of a Karta CR. The tool applies the condition through the status subresource, with the generation of the CR as `observedGeneration`. The three Karta CRs of the `karta` cluster cover three states:

- The JobSet definition gets `Ready=True`, so it shows Ready.
- The LeaderWorkerSet definition gets `Ready=False` with a reason and a message, so it shows Not Ready, with the reason and message in its tooltip.
- The RayCluster definition gets no condition, so it shows Unknown with the operator hint.

The `batch-unavailable` manifest carries a status that makes the engine return an error, which the plugin shows as Unavailable and not as the Undefined phase. Its status has no field the definition's phase rules can read. A scenario row of the cluster-independent flow produces the same label.

Only an object without a controller owner reference is a row in the Workloads table, so no manifest has one. Manifests are applied with server-side apply, and the status is applied separately through the status subresource. Image names are placeholders under `ghcr.io/example`.

### 5.4 Headlamp

Headlamp runs as a container from the official image, pinned by digest in `packages/shared/image-versions.yaml`. The tool builds a thin image on top of it that copies `headlamp-plugin/dist` and `package.json` into `/headlamp/plugins/workload-map/`. The directory name is the `name` in `package.json`, so it follows the plugin id. This is the same layout a deployed Headlamp uses, so the plugin loads the way it does for a user.

The image is the same in both flows. The kubeconfig below is the cluster-backed one. In the cluster-independent flow, each context points at a stub port, by the stub's container name, with a plain `http://` server and no credentials (5.5).

One kubeconfig serves all clusters. The tool builds it from `kind get kubeconfig --internal` of each cluster and merges the results into one file. The kubeconfig has these properties:

- The container joins the `kind` Docker network, so it reaches each API server by its control-plane container name (`<cluster>-control-plane:6443`), which is in the server certificate.
- The certificate authority is kept, so Headlamp verifies the API server and nothing is disabled.
- Each cluster has one context, renamed from `kind-<cluster>` to `<cluster>`, because Headlamp names a cluster after its context.
- The `karta` cluster has one more context, `karta-limited`, for the access-denied test.
  - Setup creates a service account in that cluster. Its cluster role can list and watch every kind in the manifests except RayCluster.
  - The token comes from a service account token secret, which does not expire during a run.
  - The context points at the same API server with that token and no client certificate. Listing RayClusters therefore returns a 403, and the other kinds list normally.

The container runs the Headlamp backend in non-in-cluster mode, with `-kubeconfig` pointing at the mounted kubeconfig file and `-plugins-dir` pointing at `/headlamp/plugins`. The tool passes these arguments to `docker run`. They are checked against the version in `image-versions.yaml` when that version moves. Only the single kubeconfig file is mounted, read-only, and not its directory.

Headlamp is ready when its `/plugins` endpoint lists `workload-map` and `/clusters/<name>/version` answers for every context. `up` waits for both before it writes `env.json`.

The container publishes `127.0.0.1` on a random port. A restart (`reload`) reuses the same port, so the address in `env.json` stays valid.

The cluster-independent flow relies on Headlamp accepting a plain `http://` cluster without credentials, passing its authentication probe, and receiving watch events from the stub. Headlamp's own e2e suites do not exercise this case. The flow proves it on every run against the pinned version. If a Headlamp release breaks it, the fallback keeps the same architecture: the stub serves TLS with a generated certificate authority that the kubeconfig keeps.

### 5.5 Stub API

The stub is a small Node HTTP server in `cluster-independent/stub/server`. It is written in TypeScript. `up` compiles it to JavaScript and converts the shared YAML manifests to JSON, so the container needs no npm dependency and no TypeScript runner. It runs as a container from a Node image pinned by digest, with only those outputs mounted, on a Docker network the tool creates for the flow.

The Headlamp container joins the same network and reaches the stub by its container name, with one port per scripted cluster. The setup is the same on Docker Desktop and on a Linux runner and needs no `host.docker.internal` or `host-gateway`. The stub publishes only its control port, on a random `127.0.0.1` port, for the tests.

The stub serves these endpoints, which the plugin and Headlamp call:

- Discovery: `/api`, `/api/v1`, `/apis`, and `/apis/<group>/<version>`, as the legacy `APIVersions`, `APIGroupList`, and `APIResourceList` types with `Content-Type: application/json`. The stub ignores the aggregated-discovery `Accept` value, and clients fall back to these types.
- Lists of each workload kind, cluster-wide and per namespace. Every list response carries `metadata.resourceVersion`.
- The watch form. Headlamp opens a watch as a WebSocket through its backend, so the stub accepts the upgrade and sends each event as one JSON text frame. A plain request gets 200 with chunked newline-delimited JSON. Either way it sends one `ADDED` event per scenario object newer than the requested resourceVersion, then a `BOOKMARK` with the current resourceVersion, and stays open until the client or a new scenario closes it.
- The Karta CRD, the Karta list, and the CRD list.
- `SelfSubjectAccessReview`, answered from the scenario.
- Namespaces, and the version and health endpoints Headlamp calls on start.

Errors are `Status` objects with `kind`, `code`, and `message`, so Headlamp shows the right alert. A request the stub does not know is logged and answered with 404, so a missing endpoint shows up on the first run. The stub keeps a request log that the control endpoint returns, so a test can assert what was requested.

### 5.6 Scenarios

The set of clusters is fixed when `up` runs, because Headlamp only knows the contexts in its kubeconfig. The file `cluster-independent/config.yaml` lists the cluster names, one port for each, and the default scenario. It also holds the name `prefix` of the run's containers and images, and `extraResources`: kinds the stub serves with no CRD in the manifests, such as the Rollout and Sandbox kinds of the phase matrix. A cluster name can contain a `/`, so the names are checked by a separate pattern that allows it (10). Two clusters cannot share a name or a port.

A scenario is a data file. It describes each cluster of that fixed set: which kinds it serves, which objects each list returns, and how each kind behaves: normal, 403, 500, or absent. It also says whether a cluster is reachable. An unreachable cluster has its listener closed. A slow kind or a stalled cluster is not part of a scenario: the test holds the browser's requests with `page.route` and releases them itself, so no timer races its checks. The objects come from the shared manifests (5.3) plus per-scenario overrides. The statuses are plain data, so adding a case to the status matrix means adding a row.

Tests share one stub and one Headlamp, so the control endpoint has a fixed contract:

- `PUT /scenario` replaces the whole state in one step, closes every open watch, drops every delay, and returns when the new scenario is applied.
- `GET /requests` returns the request log.
- Every request carries a per-run token from `env.json`, and the endpoint rejects a request whose `Host` is not the loopback address.
- An automatic `stub` fixture loads the default scenario with `PUT /scenario` before every test, ahead of its fresh browser context, so no watch or delay leaks from the previous test.

## 6. Tool Layout

The tool lives in `headlamp-plugin/e2e` and has this layout:

```
headlamp-plugin/e2e/
  README.md
  package.json                  private npm workspace; scripts: test:independent, test:backed, test:unit, tsc, lint, format, format:check
  tsconfig.base.json
  logs/                         the command and container logs of the last runs (not committed)
  packages/
    shared/                     @karta-e2e/shared: code and data both flows use
      image-versions.yaml       Headlamp image, version and digest; Node image and digest of the stub (9.3)
      manifests/                the Kubernetes YAML both flows serve or apply (refer to 5.3)
      environment/              builds and removes an environment; a test only reads env.json through it
        run-state.ts            state.json: what a run created, its labels and names
        env-file.ts             env.json, the handoff from "up" to Playwright
        image-versions.ts       reads image-versions.yaml
        docker.ts               the docker CLI, ownership by run label
        headlamp-plugin.ts      builds the plugin
        headlamp-image.ts       builds the Headlamp image with the plugin
        headlamp-container.ts   starts Headlamp and waits until it is ready
        headlamp-deploy.ts      the steps of "up" and "reload" for Headlamp
      cli/                      the command line of both flows: down, reload, flags, signals, child processes, and the logger
      test-data/                reads the manifests, the Karta statuses and the catalog
      pages/                    page objects and the UI text the tests look for
      playwright/               the shared Playwright config, test fixtures, and the test log with its named steps
      utils/                    helpers: paths, polling, validation, a fake docker for unit tests
    cluster-independent/        @karta-e2e/cluster-independent
      config.yaml               cluster names, one port per cluster, default scenario (5.6)
      playwright.config.ts
      config.ts                 reads config.yaml
      scenario.ts               turns a scenario file into the stub's state and the expected rows
      scenarios/                one data file per scenario (5.6)
      stub/                     everything about the stub (5.5), split by where it runs
        models/
          protocol.ts           the types the server, the client and the tests share
        server/                 the stub: compiled and run in the container, with Node built-ins only
          main.ts
          request-path.ts
        client/                 runs on the host
          control-client.ts     talks to the stub's control endpoint, for up and the tests
          container.ts          compiles the server, starts its container, writes the kubeconfig
      cli/
        index.ts                reads the command line and runs a command
        commands.ts             up and the flow's teardown; down and reload are shared
        names.ts                per-run names, artifact paths, the Headlamp target
      tests/                    *.spec.ts and fixtures.ts
        unit/                   the tool's unit tests, run by Node's test runner
      .artifacts/               generated: state, env, the stub build, the image context, headlamp.kubeconfig
    cluster-backed/             @karta-e2e/cluster-backed
      config.yaml
      playwright.config.ts
      config.ts                 reads config.yaml
      cluster/                  kind, kubectl, kubeconfigs, and applying the manifests
      cli/
        index.ts                reads the command line and runs a command
        commands.ts             up and the flow's teardown; down and reload are shared
        preflight.ts            the checks before up creates anything
        names.ts                per-run names, artifact paths, the Headlamp target
      tests/                    *.spec.ts and fixtures.ts
        unit/                   the tool's unit tests, run by Node's test runner
      .artifacts/               generated: state, env, kubeconfigs, image context
```

Folders are named after their role or the tool they drive, as in most Playwright and Kubernetes e2e projects:

- Types sit in the file whose code uses them. `stub/models/protocol.ts` is the only file with types alone, since the stub server, its client, and the tests share it.
- Specs end in `.spec.ts` and live in `tests/`, next to `fixtures.ts`, which extends Playwright's `test`. Unit tests of the tool end in `.test.ts`. In a flow they live in `tests/unit/`, which the Playwright config ignores. In `shared`, which has no `tests/`, they sit next to the code they test.
- File names are kebab-case.

Each flow's package has its own `up`, `down`, `reload`, `test`, and `test:unit` scripts. A developer runs `up` and `down` as `npm -w @karta-e2e/<flow> run up` and `run down`. The root scripts `test:independent` and `test:backed` run only Playwright against an environment that `up` already created, and fail fast with a message when `.artifacts/env.json` is missing. They never start or stop an environment. The root `tsc`, `lint`, and `format:check` scripts check every package. The packages depend on `shared` and never on each other.

The tool sits inside the plugin directory, so the change that adds it also touches three plugin-level settings:

- The plugin's vitest run excludes `e2e/**`. The `headlamp-plugin test` command uses the default glob, which matches `*.spec.ts`, so without the exclusion `make headlamp-plugin-build` would run the Playwright specs under jsdom. The plugin's lint and `tsc` scopes are checked the same way.
- A `.gitignore` entry covers `headlamp-plugin/e2e/**/.artifacts`, `playwright-report`, `test-results`, and `logs`. The root `.gitignore` has only the anchored `/.artifacts/` entry, so without the new entry the state files, kubeconfigs, and certificates would show as untracked and could be committed by mistake.
- The WASM replay tier (8.6) lives in `karta-wasm/test/replay/recordings.test.ts`, next to the engine it tests. `karta-wasm/test` holds the small npm package it runs from (`package.json`, its lock file, and `.gitignore`). `make test-wasm-replay` builds `karta.wasm` and runs it. It is not part of the plugin, because it tests the engine and the catalog, not Headlamp.

### 6.1 config.yaml (Cluster-Backed)

The `config.yaml` of the cluster-backed package has the following shape.

```yaml
clusters:
  prefix: karta-ui
  workers: 0
  members:
    karta:
      karta: true
      manifests: karta
      kartaCRs:
        - docs/catalog/jobset-x-k8s-io-jobset-v1alpha2.yaml
        - docs/catalog/leaderworkerset-x-k8s-io-leaderworkerset-v1.yaml
        - docs/catalog/ray-io-raycluster-v1.yaml
    plain: { karta: false, manifests: plain }
    empty: { karta: false, manifests: empty }
    bulk:
      karta: false
      manifests: bulk
      context: team/karta-ui-bulk
      generate: { count: 188, namePrefix: bulk, namespace: bulk }
```

The Headlamp image is not in this file, because both flows use it. It lives with the stub's Node image in `packages/shared/image-versions.yaml`, so each pin has one place to update:

```yaml
headlamp:
  image: ghcr.io/headlamp-k8s/headlamp
  version: v0.46.0
  digest: sha256:...
stub:
  image: docker.io/library/node
  version: <lts version>
  digest: sha256:...
```

The Karta CRs are the definitions of the kinds the manifests contain, so the cluster-installed definitions resolve real workloads instead of an unrelated kind. The plain cluster has no Karta CR, so it keeps covering the embedded catalog.

The setting `workers` is the number of worker nodes in each cluster. It is 0 while the manifests have no pods. Adding pods can raise it to 2, the shape of the repository's own e2e, with no change to the tests (13.1). The kind and kubectl versions and the node image are not in this file. They come from `hack/e2e/global.env` (5.1). Every name is validated against a strict pattern when the file is loaded, because names reach docker arguments and a Dockerfile. Each digest in `image-versions.yaml` must be a sha256.

## 7. Lifecycle of the Cluster-Backed Flow

### 7.1 up

The `up` command runs these steps:

1. Preflight. `up` refuses to start when a state file exists, when Docker is not running, when `kind` is not the version pinned in `global.env`, when `kubectl` is missing, or when a cluster, container, image tag or network with a target name already exists. The `kind` network is the one exception. Kind creates it and the developer's own clusters use it, so the preflight does not check it, the state file never records it, and `down` never deletes it. The flow only joins its Headlamp container to it. It prints a warning when the host load is high.
2. Build the plugin (`make karta-wasm`, then `npm run build`), unless `--skip-build`.
3. For each member, one at a time, create the cluster as described in the sub-steps below.
4. Build the Headlamp image, write the kubeconfig, start the container, and wait until Headlamp is ready (5.4).
5. Write `env.json`.

The sub-steps of step 3 are:

1. Check again that the cluster name is free.
2. Record the member in the state file as `creating`, with the start time, and remove any file at the run's private kubeconfig path `.artifacts/<cluster>.kubeconfig`.
3. Run `kind create cluster --name <cluster> --image $KIND_NODE_IMAGE --kubeconfig .artifacts/<cluster>.kubeconfig --config .artifacts/<cluster>.kind.yaml --wait 0s --retain`. The kind config mounts the run's owner marker into the control-plane node. Without `--retain`, kind deletes a failed cluster by name, so it could delete a cluster that another actor created between its own name check and the failure. With `--retain`, kind leaves what it created, and the tool removes it only after the ownership check below.
4. Record the ID of the control-plane container and mark the member `created`.
5. Wait for the nodes to be Ready and for `/readyz`.
6. Apply the manifests in this order: the CRDs, then wait until each CRD is Established, then the Karta CRs, then the namespaces, then the objects with server-side apply. Then read the generation of each Karta CR and apply the statuses.

Clusters are created one at a time, to keep the load on the host low (section 11).

Each resource is recorded in the state file before it is created, so a create that is interrupted is still cleaned up. The state file holds the run id and, for each resource, its kind, name, ID, state (`creating` or `created`) and start time. A recorded resource is deleted only if this run owns it, because another actor can create the same name between the preflight and the create:

- A member marked `created` is deleted only if its control-plane container still has the recorded ID.
- A member still marked `creating` is checked before it is dropped. This covers an interrupted create and a `kind create` that exits with an error, because `kind` can fail after it created its own containers.
  - A start time cannot prove ownership. Another actor can create the same name after the recorded start time and before `kind create` runs.
  - The proof is an owner marker. Before `kind create`, the tool writes a file that only this run names, and the kind config mounts it read-only into the control-plane node.
  - Kind mounts it when it creates the node container, before any setup action, so the proof exists even when kubeadm times out or the create is interrupted. The kubeconfig is no proof, since kind writes it only at the end of a create.
  - The tool deletes the cluster only if the control-plane container mounts that file, as `docker inspect` reports its source.
  - If the container does not mount it, ownership cannot be proved. The tool then leaves the retained cluster untouched, drops the entry, and prints the cluster name in the `down` output. The message says that the cluster may belong to another actor and must be left in place unless the developer knows that nothing else on the host created a kind cluster of that name. Only then may the developer delete it, with `kind delete cluster --name <cluster> --kubeconfig <a new, empty file>`, so the default kubeconfig is not edited (7.2).
  - No other proof is available in that case. The control-plane container of a cluster that another actor created in the same window has the same name and looks the same, so the tool prefers a leftover cluster to a deleted one that is not its own.
- The other objects follow the same rule. Every container, image, and network the tool creates carries the label `karta-e2e-run=<run id>`, and its ID is recorded after the create. `down` deletes an object only if its recorded ID still matches, never by name alone.
  - An object created before its ID was recorded (the process stopped between the create and the write) is found by the run label.
  - `down` lists the objects that carry `karta-e2e-run=<run id>` for the run id in the state file, records each ID, and then deletes it.
  - The run id is random and unique to the run, so a match on it proves ownership, and a name never does.

### 7.2 down and Failure Handling

`down` reads the state file and deletes the container, the clusters, the image, and the network it lists. It also lists the objects that carry the run label of the state file (7.1), so an object whose ID was not recorded is still found. It never matches by name alone and applies the ownership rule of 7.1, so an object that belongs to the developer is never touched. It deletes a cluster with `kind delete cluster --name <cluster> --kubeconfig .artifacts/<cluster>.kubeconfig`. Without that flag, kind removes the cluster from the default kubeconfig of the developer, which the tool must never edit. After every deletion succeeded, `down` deletes the generated files, except the exported logs, and deletes `state.json` last.

- If `up` fails, it removes what it created, unless `--keep` is given. The exception is a cluster whose `kind create` failed before its ownership could be proved (7.1). That cluster stays, and `up` prints its name for manual cleanup.
- On SIGINT, SIGTERM, or SIGHUP, `up` stops the step that is running, removes what it created, and exits with 130, 143, or 129. A second signal exits immediately. A signal during `kind create` has the same exception as a failed create: kind is stopped before it writes its kubeconfig, so the cluster is removed only if ownership can be proved (7.1), and otherwise it stays and `up` prints its name.
- If a deletion fails, the state file is kept, with the entries that are left, so `down` can be run again.
- On failure, `up` exports the kind logs of its clusters into `.artifacts/` (`kind export logs`), so CI can upload them.
- The state file is written atomically, so a crash never leaves a half-written file.
- An unknown option is an error, so a typo of `--keep` cannot delete a setup the developer wanted to keep.

### 7.3 reload

After a plugin change, `reload` rebuilds the plugin and the image and replaces only the Headlamp container. The clusters, the stub, and the manifests stay. `reload` is available in both flows, and the cluster-independent flow is the quick inner loop. It works in these steps:

1. Build the plugin and the image. If the build fails, the running Headlamp stays.
2. Start a check container on a temporary port, and wait until it is ready (5.4). This proves that the new build starts, and it is not kept.
3. Stop and remove the old container and the check container, start the final container on the recorded port, and wait until it is ready.
4. Update `state.json` with the image ID and with the ID, name, and port of the new container, and remove the entries of the old container and of the check container after both are deleted. The check container of step 2 is named with the run suffix plus `-reload`, and it is recorded and labeled `karta-e2e-run=<run id>` before it starts, so an interrupted `reload` leaves nothing that `down` cannot find. The final container of step 3 has the normal per-run name, and `down` finds it by its recorded ID. `env.json` keeps the same address, because the port is the same.

If a step after the old container stopped fails, `reload` reports it and leaves `state.json` pointing at the objects that exist.

### 7.4 Lifecycle of the Cluster-Independent Flow

`up` builds the plugin and the image, creates the Docker network, starts the stub container, starts the Headlamp container, waits until Headlamp serves every scripted cluster and has loaded the plugin, and writes `env.json`. `down` stops the two containers and removes the image and the network. The flow records what it started in a state file, so `down` removes exactly that and never matches by name. The preflight of 7.1 and the ownership rule for containers, images, and networks apply to this flow too. There are no clusters to create, so a failed `up` removes the containers, the image, and the network. The signal rules of 7.2 apply.

## 8. Tests

### 8.1 How a Test Works

Each test starts in a fresh browser context and opens the clusters it needs directly by URL, so no test depends on the markup of Headlamp's Home page. The URL is the selection: `/c/<cluster>/...` opens one cluster, and `/c/<a>+<b>/...` joins several, with the first one as the current cluster. Headlamp has no saved selection to preload. The browser context only preloads `detailDrawerEnabled=false` through the Playwright `storageState`, so Workload Details opens as a page. One test of the cluster-backed flow goes through the chooser the way a user does: connect each cluster on the Home page, tick it, and click View Clusters. Then each test opens a view and reads the table the way a user sees it, page by page (the tables show 15 rows at a time).

A page object per concern keeps the specs readable: `HeadlampApp` for opening clusters and navigation, `Table` for headers, rows, pagination, and filters.

### 8.2 Test List

The cluster-independent flow has the tests below. The tag says when each test must run (8.5).

| Tag | What it checks |
|---|---|
| engine | One scripted object per phase (all nine phases) shows the expected chip. This checks that each phase the engine returns is rendered, not that the engine maps a kind correctly. Adding a case is adding a data row. |
| engine | A workload that matches several phases shows several chips in severity order. A workload with no mapping shows Undefined, with or without the definition link. These cover three catalog definitions, so the mapping of the other definitions that have a recording is checked by the WASM replay tier (8.6). |
| engine | The manifest workloads of two clusters list together, and a failed evaluation shows Unavailable. |
| engine | The Definitions view lists every stable catalog definition and no experimental one. |
| ui | A kind that returns 500 shows its error alert, and the other kinds still list. An unreachable cluster keeps the rows of the other cluster. The operator hint shows only for a definition with no Ready condition. |
| ui | A slow kind holds every row back while the page loads, even after the browser has the rows of the other kinds, and then all rows show. |
| ui | A stalled cluster holds every row back, even after the browser has every list of the other cluster, and then all rows show. |

The `ui` tests of this flow are those that need a failure a real cluster cannot produce on demand: a server error, an unreachable or slow cluster, a failed discovery. One exception is the operator hint. It runs here too, because the stub serves the Karta CR at once, and the cluster-backed flow checks it again. The other UI tests run on real kind clusters, in the cluster-backed flow.

Workload Details, first version. The view opens as a page or a drawer for one workload. The cluster-independent flow covers its error states, its refresh, and the cases that need a scripted answer. The status chips come from the engine, so the first case is tagged `engine`. The rest depend on the plugin code only and are tagged `ui`. A case that checks engine output is always tagged `engine`, even when it sits in a view with other `ui` cases.

| Tag | What it checks |
|---|---|
| engine | Opening a workload from the table shows its name, kind, and status chips, and the route names its cluster. |
| ui | A workload that does not exist shows "Workload not found", and a read that is denied shows "Access denied", each with a link back to the workloads. |
| ui | A kind that the cluster does not serve shows "Kind not served" or "Discovery failed", and a kind with no Karta definition shows "No Karta definition". |
| ui | A reference with an unsafe name or a namespace that is not allowed shows "Invalid workload reference" or "Namespace not allowed". |
| ui | When a later read fails while the workload is shown, the last known state stays with a "Could not refresh" warning. |
| ui | When the access review for the workload is denied but the read is served, the "Native resource" link is hidden and the rest of the header shows. A real cluster that denies the read shows "Access denied" instead, so only the stub can produce this case. |

Workload Details, deferred. These need pods or child objects, so they wait for the pod manifests (13.1):

- The workload tree: the child objects the engine computes for a workload, shown in the Workload Tree section.
- The vitals: resource figures read from the pods.
- The YAML link and the Show in Map link.
- The drawer mode. The tests turn the drawer setting off, so Workload Details opens as a page.

The cluster-backed flow has the tests below.

| What it checks |
|---|
| The table lists each manifest workload of two clusters one time. |
| One manifest per main status shows its expected chip. This is a smoke check, because the full phase matrix is in the cluster-independent flow. |
| A cluster with the Karta CRD shows Origin for each of its three definitions: Ready for the JobSet one, Not Ready with its reason and message for the LeaderWorkerSet one, and Unknown with the operator hint for the RayCluster one. Each shows an Instances count above zero, so the status of its workloads is computed by a cluster-installed definition. |
| When only clusters without the CRD are open (`plain`, `empty`), the Definitions view shows the catalog banner and no Origin or Ready column. With `karta` and `plain` open together there is no banner and Origin stays. |
| The Instances count of each definition equals the real number of workloads of its kind. |
| The `karta-limited` context (5.4) is denied RayClusters by role-based access control (RBAC), so the Workloads view shows a 403 error alert for RayCluster. The plain cluster serves LeaderWorkerSets but has none, and no alert names them, so a refused kind and an empty kind look different. |
| The chooser on Headlamp's Home page selects the clusters a user ticks and opens the same views as a direct URL. |
| The filters, the pagination, and the Cluster column work with 200 workloads across the karta, plain, and bulk clusters, including the bulk context, whose name contains a `/`. |

The cluster-backed flow also covers the Workload Details view on real clusters.

| What it checks |
|---|
| A workload opened from the table shows its name, its namespace, and its kind with its API version. The Back button returns to the table, and the workload is still listed. |
| On `karta` the definition line names the cluster's Karta definition as a link, marked "cluster". On `plain` it names the same definition from the embedded catalog as text, marked "embedded catalog". |
| The "Native resource" link opens Headlamp's own page of the workload. |
| When the workload's status changes through the status subresource, the view shows the new status without a reload, within its 10-second refresh, and no "Could not refresh" warning shows. The test puts the original status back, as the clusters live for the whole run. |

### 8.3 Where Expected Values Come From

These sources set the expected values, depending on the flow:

- The set of rows a table must list is read from the shared manifest files and from `docs/catalog`, so editing a manifest changes the expectation with it.
- In the cluster-independent flow, the expected chip of each case sits in the scenario data next to the object that produces it.
- In the cluster-backed flow, the statuses and the Instances counts are typed in the specs. They are an independent oracle: if a status evaluation breaks, the expectation does not break with it.
- A few definition names are pinned (some listed, one experimental definition absent), so a wrong rule shared by the plugin and the test is still caught.

### 8.4 Reliability Rules

These rules keep the tests stable on a loaded host:

- Exact-list assertions poll, because rows arrive kind by kind and a slow cluster can answer late. A poll passes at the first moment the rows match, so a late extra row could arrive after it passed. The helper therefore waits for a completion signal before it asserts the exact list. In the cluster-independent flow the signal is the stub request log showing one list call for each requested kind and cluster. In the cluster-backed flow the signal is the end of the table's loading state. The plugin keeps `loading` true, and withholds all rows, until every expected kind of every selected cluster has reported rows or an error, so a pending kind list holds the state open and no row can arrive after it ends.
- Headlamp shows a "Try Again" page when its authentication probe fails twice with a timeout, a 502 or a 504. Headlamp retries the probe one time itself, with a 3 second timeout, and the stub answers the probe path immediately. A user would press the button, so the helper presses it, but at most three times in a test, whatever tables the test opens. Each press is recorded as an annotation on the test, and a fourth press fails the test. This keeps a real regression from hiding behind retries.
- No test retries (`retries: 0`) and one worker, because the tests of a flow share its clusters or its stub. On CI, a test left with `.only` fails the run (`forbidOnly`).
- Tracing is off by default. It slows every test, and on a busy host saving a trace can stall the close of the browser context past the test timeout. A failed test keeps its screenshot and three logs instead: `browser-log.txt` (console errors and warnings, page errors, and requests that failed or answered 400 and up), `test-log.txt` (the steps the test ran, their times, and what each saw), and, in the cluster-independent flow, `stub-requests.txt` (every request the stub answered). The page objects and the stub fixture run their actions as named Playwright steps, so a failure names its step and the HTML report shows each test as a tree of steps. `--trace on` records a full trace for one run.
- `kubectl` calls retry on transient timeouts, and the API server must answer `/readyz` before manifests are applied.

### 8.5 Which Flow Runs When

The WASM replay tier (8.6) and the cluster-independent flow are the quick and stable checks, so they gate changes to the Workload Map Go code that goes into the WASM build. The tests of the cluster-independent flow carry one of two Playwright tags:

- `engine`: the result depends on how the plugin renders what the WASM engine returns for scripted objects. These tests check rendering, not the mapping of a kind.
- `ui`: the result depends on the plugin code only, such as the failure alerts and the filters. A test that checks engine output is tagged `engine`, even when it sits in a view of `ui` tests.

The following table shows which suites run for a change under each path.

| Change | Runs |
|---|---|
| `karta/sdk` | replay suite (`make test-replay`), WASM replay tier and the UI `engine` tests |
| `karta-wasm` | WASM replay tier and the UI `engine` tests |
| `docs/catalog` | replay suite, WASM replay tier, the UI `engine` tests, and the cluster-backed flow |
| `test/e2e/recorded_data` | replay suite and WASM replay tier |
| `charts/karta/crds`, `hack/e2e/global.env` | cluster-backed flow, because it applies or reads them |
| `headlamp-plugin` | both UI flows in full |

The `karta/sdk` row includes the `engine` tests because the WASM binding marshals SDK types, so a field change in the SDK changes the output the plugin renders. The `docs/catalog` row includes them because the catalog is embedded in the WASM engine, and the `engine` tests use catalog definitions (8.2), so a catalog edit can change what the Definitions and Workloads views show. The cluster-backed flow does not run on a change that only touches the WASM source. A test belongs in the cluster-independent flow when its result depends on the engine output for scripted objects, and in the WASM replay tier when it checks the engine's mapping of a recorded workload. It belongs in the cluster-backed flow only when it needs real Kubernetes behavior. CI follows the practice of the repository's own e2e jobs:

- A change-detection step compares the pull request with its base with `git diff` on named paths, and the job runs only when something changed. The paths are the ones in the table above, and the table is the single list of them.
- The cluster-backed job installs kind and kubectl with `helm/kind-action` in `install_only` mode, at the versions in `hack/e2e/global.env`.
- Each flow and the WASM replay tier has a make target, in the style of `e2e-up` and `test-replay`: `e2e-headlamp-independent`, `e2e-headlamp-backed`, and `test-wasm-replay`. A flow target runs `up` and the tests and leaves the environment up for inspection. `e2e-headlamp-down` removes it, `headlamp-e2e-deps` builds the plugin and installs the tool, and `check-headlamp-e2e` runs the tool's checks.
- On failure the job uploads the kind logs, the command logs, the Playwright test results, and the HTML report, and it always tears down. From `.artifacts/` it uploads only the `logs/` directory of the cluster-backed flow, never the kubeconfigs next to it, which hold cluster credentials.
- Each step has its own time limit, and the job's limit is above their sum. A step that runs out of time fails as a step, so the diagnostics and the upload still run. In each flow step, `E2E_RUN_TIMEOUT_MINUTES` ends the Playwright run before the step limit, so a run where most tests time out still writes its report and attachments.

The first job implements the `headlamp-plugin` row. It is the Headlamp Plugin UI E2E job in `.github/workflows/ci.yaml`. It also runs when `docs/catalog`, the `Makefile`, or that workflow file changes: the tool's unit tests compare its manifests with the catalog, and the job's commands are make targets. When the flows join the job, `karta-wasm`, `karta/sdk`, and `charts/karta/crds` join this list. It arrives with the shared package, which adds the install and check steps, and each flow adds its own steps when it is merged. It calls the make targets, except for the two teardown steps, which call each flow's `down` script directly. It builds the plugin once and installs the tool and Chromium. It runs the tool's checks (`tsc`, `lint`, `format:check`, and the unit tests). It then runs the cluster-independent flow and the cluster-backed flow, and writes the time of each to the job summary. The cluster-backed flow runs even when the cluster-independent one fails, so one run reports the failures of both. A teardown step after each flow always runs. The plugin's own lint and unit tests run in the separate Headlamp Plugin Build job. The jobs for the other rows come later (13). The WASM Replay job runs `make test-wasm-replay` on every change, with Go and Node only.

### 8.6 WASM Replay Tier

Today nothing runs the compiled `karta.wasm` against the catalog. The `karta-wasm` Go tests run the bindings natively, and the plugin's `karta.test.ts` mocks `WebAssembly.instantiateStreaming`. This tier closes that gap. It is not part of the 8.5 gate: it runs in its own CI job, the WASM Replay job, on every change.

It is a Node test with no Headlamp and no browser:

1. It depends on `make karta-wasm`. It loads `karta-wasm/karta.wasm` and the `karta-wasm/wasm_exec.js` that the target copied from the same Go toolchain, never a global copy. It runs the file in the global scope, creates the Go object, calls `go.run` without awaiting it (the module ends in `select{}`), and polls for the registered global with a deadline. A missing file fails with a message that names the make target. It then calls the same bindings the plugin calls.
2. For every recording under `test/e2e/recorded_data`, it takes the definition the recording names from `docs/catalog`, walks the recorded states, and asserts that the phases the engine returns include the recorded state. The Go replay suite makes the same assertion on `MatchedStatuses`, while the WASM binding returns `Status.Phases` of the tree. The two use different engine paths, so a disagreement on a recording is a bug in the engine or the binding. The first run found one, since fixed: the three grove PodCliqueSet recordings failed, because the catalog expression of the scaling groups iterated over a field those workloads do not have. The Go replay did not catch it, since it only reads the root status.
3. It runs in seconds and covers every definition that has a recording. A definition without a recording is not covered by either replay, so the tier prints the definitions it could not cover, to keep the gap visible. A new definition ships with a recording (the repository rule), which closes the gap for it.

The test lives in `karta-wasm/test/replay/recordings.test.ts`, because it tests the engine and needs neither flow nor the plugin. It runs from the npm package in `karta-wasm/test`, whose dependencies are a YAML parser for the recordings and Prettier for its format check. `make test-wasm-replay` builds `karta.wasm` and runs it. It runs in the WASM Replay job of `.github/workflows/ci.yaml`, not in `make check`. It reads the recording format itself, in a few lines of TypeScript.

## 9. Technology Choices

The following table lists each choice, its version, and the reason for it.

| Concern | Choice | Version | Why |
|---|---|---|---|
| Language | TypeScript | 6.0.3, as the plugin | Same language and version as the plugin, so contributors need nothing new. The two are bumped together. |
| Test runner | Playwright Test | 1.x, as the lock file resolves it | Refer to 9.1. |
| CLI runner | tsx | 4.x | Runs the TypeScript CLI without a build step. |
| Lint | ESLint, with the plugin's config | as the plugin | The same rules as the plugin, run with `--max-warnings 0`, so the tool's code is held to the same standard. |
| YAML | yaml | 2.x | Reads config and manifests. |
| Clusters | kind | `KIND_VERSION` in `hack/e2e/global.env` | Refer to 5.2. |
| Kubernetes | `kindest/node` image | `KIND_NODE_IMAGE` in `hack/e2e/global.env` | The same pins as the repository's other e2e. The value is a version tag, not a digest, so the tag can resolve to a different image over time. |
| Headlamp | official container image, pinned by digest | in `image-versions.yaml` | The same artifact users run. |
| Browser | Chromium (Playwright) | bundled | One browser is enough for a plugin UI. |
| Stub API | Node `http` module, in a pinned Node image | built in, image in `image-versions.yaml` | No npm dependency. The one pin it adds is the Node image (9.3). |
| Packages | npm workspaces | built in | Two flows and a shared package in one folder. |

All dependencies are development dependencies. The direct ones have MIT, Apache-2.0, or ISC licenses. The plugin's lint config brings in the same transitive packages it brings into the plugin, `axe-core` (MPL-2.0) among them.

### 9.1 Playwright over Cypress

Playwright fits this plugin better than Cypress, for three reasons:

- Headlamp's own e2e suite uses Playwright, so the selectors, page-object style, and CI knowledge carry over.
- Playwright has auto-waiting locators, `expect.poll`, traces, and a reporter out of the box.
- Cypress would add a second browser-test stack with no gain for this plugin.

### 9.2 Prior Art

Public projects and this repository were compared:

- [Headlamp's own e2e tests](https://github.com/kubernetes-sigs/headlamp) use Playwright with page objects, mock the API with route interception, and poll with `expect.poll` and `toPass`. They never press the Try Again button in normal tests. This tool adopts the page objects and polling, and caps the Try Again presses.
- The stub-API suites of Headlamp run a Go fake API in the test process against a local backend. This tool runs the stub as a container because Headlamp itself runs in one.
- The repository's e2e scripts clean up through `EXIT` traps, and `hack/demo-grafana-exporter/up.sh` exits 130 or 143 on `INT` and `TERM`. The tool follows those exit codes.
- The repository's own e2e records real workloads on kind (`make record-e2e`) and replays them offline (`make test-replay`). This tool follows its kind pins, its `kind create cluster` shape, and its CI practice.

Two public projects were also read for the split into flows:

- Headlamp's e2e tests keep one package and select a run by Playwright config file. Their README calls the specs that need no cluster cluster-independent. This tool uses one package per flow instead, so each flow has its own scripts and artifacts for CI.
- [Kiali's](https://github.com/kiali/kiali) Playwright suite selects runs with Playwright tags and projects, and has an offline suite that needs no live cluster. This tool tags tests as `engine` or `ui` for the same purpose.

No comparable project keeps a teardown state file, so that part of the design has no direct precedent.

### 9.3 Keeping the Pins Current

Each pin of the tool has an owner that keeps it current:

- The npm dependencies of `headlamp-plugin/e2e` (Playwright, tsx, yaml, TypeScript, ESLint) are covered by Renovate's npm manager, like the plugin's own, including the `headlamp-plugin npm` group. A Playwright bump moves the Chromium build with it.
- The Headlamp image and the stub's Node image, both with version and digest in `packages/shared/image-versions.yaml`, match no existing Renovate manager, so the change that adds the tool also adds a custom regex manager to `renovate.json` with the docker datasource.
- The kind, kubectl, and node image pins come from `hack/e2e/global.env`, which is edited by hand today. No Renovate rule or `check-updates.sh` script covers them.
- The minimal CRD copies in `manifests/base/crds` are not tracked by Renovate. A unit test in the shared package checks that each copy serves the group, version, and kind of the catalog definitions the manifests use, so a catalog change that moves a version fails offline.
- `check-updates.sh` reports upstream operator tags. This tool installs no operator, so it adds none.

## 10. Security and Robustness

The tool follows these rules:

- No credentials are committed. The generated kubeconfigs and certificates live under `.artifacts/`, which is mode 0700 and which the change adds to `.gitignore` for every package (6).
- Only the single kubeconfig file is bind-mounted, read-only, and not its directory. The file holds the admin client key of a kind cluster. On Linux the tool gives it to the Headlamp container user when it may change the owner, which needs root. Otherwise, as for a developer or a CI runner, it makes the file readable by all (0644) so the container user can read it, and the 0700 `.artifacts` directory keeps other host users out.
- The 0700 directory protects the files, not the running environment. Headlamp has no login in this mode, so any local user can use its published port with the kubeconfig's rights, and kind nodes are privileged containers. Run the tool on a single-user host or a CI runner.
- Programs run without a shell, so arguments are never parsed or expanded. The one exception is the fixed `bash` command that reads `hack/e2e/global.env` (5.1).
- Names from `config.yaml` are validated before they reach a Dockerfile or a command. Scenario cluster names are checked by a separate pattern that allows a `/`, and they are written only through a YAML serializer, never interpolated into a command or a Dockerfile.
- The Headlamp image and the stub's Node image are pinned by digest. The kind node image is pinned by version tag only, as in the repository's other e2e (9), so it is the one image that can change without a change to the pin.
- The published Headlamp port binds to `127.0.0.1` only. The stub container is attached only to the flow's Docker network and publishes only its control port, on `127.0.0.1`. It holds no credential. The scenario ports are not published, but on a Linux host any local process can still reach a container address. The control endpoint therefore requires a per-run token from `env.json` and rejects a request whose `Host` is not the loopback address, so a stray local request or a cross-origin page cannot change a running test. The `kind` network of the cluster-backed flow is shared with the developer's own clusters and gives no isolation.

## 11. Known Limits

The first version has these limits:

- CI runs the UI flows only for a change under `headlamp-plugin` or to the workflow (8.5). The WASM replay tier runs in its own CI job on every change, and is not part of `make check`.
- A `kind create` that fails or is interrupted before it starts the control-plane container leaves nothing to clean up. A retained cluster whose control-plane does not mount this run's owner marker is left for manual cleanup (7.1), and the tool prints its name and the check to make before deleting it.
- A saturated host makes API servers slow. Headlamp then shows "Failed to get authentication information", and the control-plane containers can restart. Stop other clusters and run again. The tool warns when the host load is high.
- The stub can drift from the real API. One cluster-backed test checks the 403 shape, and the other stub behaviors have no check yet.
- The manifests have no pods. Four kind clusters use more memory and start slower than simulated ones.
- The Linux bind-mount permission fix and the stub network setup (5.5) were not run on Linux.
- Some catalog definitions have no recording, so the WASM replay tier cannot cover them (8.6). The tier prints them.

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
| One cluster with and without the Karta CRD in turn | Cannot test the multi-cluster cases, which are a main risk. |

## 13. Future Work

The next steps, in order, are:

1. Run the remaining tests per view (more filters, sorting, search, the refresh interval).
2. Add pods to the manifests (13.1), and test the workload details page.
3. Add the CI jobs for the other rows of 8.5.

### 13.1 Adding Pods to the Manifests

Pods change the setup more than the tests. The steps are:

1. Cluster shape: set `clusters.workers` to 2 so pods do not share a node with the API server. The specs never read the node count, so nothing else changes.
2. Pod manifests: kind runs a real kubelet, so pod status is computed and cannot be applied through the status subresource. Each pod in the manifests has to reach the state a test expects: Running, Failed, or Completed.
3. Images: the placeholder images under `ghcr.io/example` cannot be pulled. Pod manifests need small real images, loaded into kind before the run so it needs no network. The tool runs the same steps for each cluster (`docker pull`, `docker tag`, `kind load docker-image --name <cluster>`) as `preload_image` in `hack/e2e/operators/_common.sh` does for one cluster, because that helper is a bash function bound to one `CLUSTER_NAME`.
4. Waiting: `up` waits until every pod in the manifests reaches its target state, so a test never sees a transitional state. The wait is in the manifest step, not in each test.
5. Expected statuses: workloads that now have pods can show different phases, so the typed expectations in the cluster-backed specs are revisited.
6. Cluster-independent flow: pods are more scripted objects, taken from scenario data, and the engine tests gain cases.
