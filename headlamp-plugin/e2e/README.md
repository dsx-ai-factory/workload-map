<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Headlamp Plugin UI e2e Tests

This tool runs the built plugin in a real Headlamp and drives it in Chromium with Playwright. The design is in [docs/design/headlamp-plugin/headlamp-plugin-ui-e2e-tests.md](../../docs/design/headlamp-plugin/headlamp-plugin-ui-e2e-tests.md).

This workspace holds the code the flows share, in `packages/shared`. The design defines two flows, which differ only in where Headlamp reads its data: a stub Kubernetes API, or real kind clusters. Each flow arrives as its own package, with its commands and its section in this page.

The Headlamp Plugin UI E2E job in `.github/workflows/ci.yaml` runs on a change under `headlamp-plugin`. It installs the tool and checks its code with the make targets below, which also work from the repository root:

```sh
make headlamp-e2e-deps          # build the plugin, install the tool and Chromium
make check-headlamp-e2e         # tsc, lint, format check, unit tests
```

## Setup

Run these once, from `headlamp-plugin/e2e`:

```sh
npm ci
npx playwright install chromium
```

## Debug a Failure

A failed test leaves its files in `packages/<flow>/test-results/<test>/`:

- `test-failed-1.png`: the page when the test failed.
- `browser-log.txt`: console errors and warnings, page errors, and requests that failed or answered 400 and up.
- `test-log.txt`: the steps the test ran, with their times, and what each saw, such as the rows read, the filter options, or the lists a wait was still missing. Its last lines are also printed with the failure.

The HTML report shows the same steps as a tree. A failure names the step it happened in.

`npx playwright show-report packages/<flow>/playwright-report` opens the HTML report.

Each command also writes a log to `logs/`, with a time and a level on each line. The next run of the same command replaces it:

- `<flow>-up.log`, `<flow>-down.log` and `<flow>-reload.log`: what the command printed, and the output of the programs it streams, such as `kind`.
- `<container>-container.log`: the output of the stub and of Headlamp, which `down` saves before it removes their containers.

Tracing is off by default. It slows every test, and on a busy host it can stall the test's teardown. To record a full trace for one run, add `--trace on` to the flow's test command, then open `trace.zip` from the test's results with `npx playwright show-trace`.

## Commands of a Flow

Each flow package has the same three commands, run as `npm -w <flow package> run <command>`:

- `up` builds the plugin, creates the environment, and writes the Headlamp address to the flow's `.artifacts/env.json`.
- `reload` rebuilds the plugin and replaces only the Headlamp container, so the address does not change.
- `down` removes what `up` created.

Options:

- `--skip-build` reuses `headlamp-plugin/dist` for `up` and `reload`.
- `--keep` leaves a half-created environment in place when `up` fails.

An unknown option is an error.

## Cleanup and Ownership

`down` deletes only what the state file of its flow lists, and only what this run can prove it created:

- A docker object must carry the label `karta-e2e-run=<run id>`.
- A kind cluster must be proved the same way by the flow that creates it.

A cluster that cannot be proved is left alone, and `down` names it. The developer's own clusters, and the `kind` network they share, are never touched.

If `down` fails, the state file is kept, so `down` can run again.

## Add a Test

- The manifests in `packages/shared/manifests/` are shared by the flows.
- Spec files end in `.spec.ts` and live in each flow's `tests/`. Unit tests of the tool end in `.test.ts`: in a flow they live in `tests/unit/`, which Playwright ignores, and in `shared` they sit next to the code they test. The plugin's `vitest.config.mts` excludes `e2e/**`, so its unit test run does not collect them.

## Check the Tool's Code

```sh
npm run tsc
npm run lint
npm run format:check
npm run test:unit
```
