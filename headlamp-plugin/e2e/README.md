<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Headlamp Plugin UI e2e Tests

This tool runs the built plugin in a real Headlamp and drives it in Chromium with Playwright. The design is in [docs/design/headlamp-plugin/headlamp-plugin-ui-e2e-tests.md](../../docs/design/headlamp-plugin/headlamp-plugin-ui-e2e-tests.md).

It has two flows. They differ only in where Headlamp reads its data:

| Flow | Data comes from | Needs |
|---|---|---|
| cluster-independent | A stub Kubernetes API that serves scripted objects | Docker |
| cluster-backed | Four real kind clusters | Docker, kind, kubectl |

The Headlamp Plugin UI E2E job in `.github/workflows/ci.yaml` runs both flows on a change under `headlamp-plugin`. It uses the make targets below, which also work from the repository root:

```sh
make headlamp-e2e-deps          # build the plugin, install the tool and Chromium
make check-headlamp-e2e         # tsc, lint, format check, unit tests
make e2e-headlamp-independent   # up and test; the environment stays up
make e2e-headlamp-backed
make e2e-headlamp-down          # remove what both flows created
```

## Setup

Run these once, from `headlamp-plugin/e2e`:

```sh
npm ci
npx playwright install chromium
```

The cluster-backed flow uses the kind, kubectl, and node image versions in `hack/e2e/global.env`. Install that kind version. An exported `KIND_VERSION`, `KIND_NODE_IMAGE`, or `KUBECTL_VERSION` overrides the file, as in the repository's other e2e.

## Run the Cluster-Independent Flow

The cluster-independent flow is the quick one.

```sh
npm -w @karta-e2e/cluster-independent run up
npm run test:independent
npm -w @karta-e2e/cluster-independent run down
```

`up` builds the plugin, starts the stub API and Headlamp, and writes the Headlamp address to `.artifacts/env.json`. Each test loads its scenario into the stub before it opens a page.

## Run the Cluster-Backed Flow

```sh
npm -w @karta-e2e/cluster-backed run up
npm run test:backed
npm -w @karta-e2e/cluster-backed run down
```

`up` creates the clusters one at a time and applies the manifests, which takes a few minutes.

## Run a Subset

The cluster-independent tests carry a tag. `@engine` tests depend on what the WASM engine returns. `@ui` tests depend on the plugin code only.

```sh
npm run test:independent -- --grep @engine
```

## Debug a Failure

A failed test leaves its files in `packages/<flow>/test-results/<test>/`:

- `test-failed-1.png`: the page when the test failed.
- `browser-log.txt`: console errors and warnings, page errors, and requests that failed or answered 400 and up.
- `stub-requests.txt`: every request the stub answered, in the cluster-independent flow only.
- `test-log.txt`: the steps the test ran, with their times, and what each saw, such as the rows read, the filter options, or the lists a wait was still missing. Its last lines are also printed with the failure.

The HTML report shows the same steps as a tree. A failure names the step it happened in.

`npx playwright show-report packages/<flow>/playwright-report` opens the HTML report.

Each command also writes a log to `logs/`, with a time and a level on each line. The next run of the same command replaces it:

- `<flow>-up.log`, `<flow>-down.log` and `<flow>-reload.log`: what the command printed, and the output of the programs it streams, such as `kind`.
- `<container>-container.log`: the output of the stub and of Headlamp, which `down` saves before it removes their containers.

Tracing is off by default. It slows every test, and on a busy host it can stall the test's teardown. To record a full trace for one run, add `--trace on`:

```sh
npm run test:independent -- --trace on --grep "a failed refresh"
npx playwright show-trace packages/cluster-independent/test-results/<test>/trace.zip
```

## Change the Plugin

After a plugin change, `reload` rebuilds the plugin and replaces only the Headlamp container. The stub or the clusters stay, and the address does not change.

```sh
npm -w @karta-e2e/cluster-independent run reload
```

Options:

- `--skip-build` reuses `headlamp-plugin/dist` for `up` and `reload`.
- `--keep` leaves a half-created environment in place when `up` fails.

An unknown option is an error.

## Cleanup and Ownership

`down` deletes only what the state file of its flow lists, and only what this run can prove it created:

- A docker object must carry the label `karta-e2e-run=<run id>`.
- A created kind cluster must still have the recorded control-plane container.
- A cluster whose create was interrupted must mount the run's owner marker file in its control-plane node.

A cluster that cannot be proved is left alone, and `down` names it. The developer's own clusters, and the `kind` network they share, are never touched.

If `down` fails, the state file is kept, so `down` can run again.

## Add a Test

- Expected values for a scenario sit next to the object in `packages/cluster-independent/scenarios/`. A new phase case is a new row.
- The manifests in `packages/shared/manifests/` are used by both flows.
- The cluster-backed specs type their expected statuses and counts on purpose, so a broken evaluation is not mirrored by the expectation.
- Spec files end in `.spec.ts` and live in each flow's `tests/`. Unit tests of the tool end in `.test.ts`: in a flow they live in `tests/unit/`, which Playwright ignores, and in `shared` they sit next to the code they test. The plugin's `vitest.config.mts` excludes `e2e/**`, so its unit test run does not collect them.

## Check the Tool's Code

```sh
npm run tsc
npm run lint
npm run format:check
npm run test:unit
```

## WASM Replay Tier

The WASM replay tier is not part of this workspace. It lives in `karta-wasm/test/replay` and runs every recording under `test/e2e/recorded_data` through the built `karta.wasm` in Node, with no browser:

```sh
make test-wasm-replay
```
