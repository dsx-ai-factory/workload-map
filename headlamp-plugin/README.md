<!--
SPDX-License-Identifier: Apache-2.0
Copyright (c) 2026 NVIDIA Corporation
-->

# Workload Map Headlamp Plugin

A [Headlamp](https://headlamp.dev) plugin that lists the workloads in a cluster, whatever their type, with a normalized status and a map of their components. It works for any type that has a Karta definition (`kartas.run.ai`), with no per-type adapter.

The plugin has no server-side component. It runs the Workload Map engine in your browser, compiled to WebAssembly, and it reads the cluster through Headlamp with your own credentials. The Karta Operator is not required.

<!-- Screenshot: the Workloads table and a workload map. Add as an image here. -->

## What the plugin shows

The plugin adds a Workload Map entry to the Headlamp sidebar with two pages.

- Workloads (`/workload-map/workloads`) puts every workload that has a definition in one table. The columns are Workload, Type, Namespace, Status, Age, Cluster (only when you select more than one cluster), and Components (hidden by default). A workload can match several statuses at once, such as Running and Degraded, so a row can show more than one status. You can filter by name, type, namespace, status, and cluster.
- Definitions (`/workload-map/definitions`) lists the definitions the plugin can use, from the built-in catalog and from `Karta` resources in the cluster. Each row shows the number of components, the live number of instances, and the origin. When both sources define the same group, version, and kind, the cluster definition wins.

Select a workload to open its view: a header, its vitals, and a map of its components and instances with their status.

The plugin reads the namespaces and clusters you selected in Headlamp. A workload shows up when a definition covers its type and the cluster serves that type. If the engine fails to load, the pages show an error with a Retry button.

To open the plugin, select Workload Map in the Headlamp sidebar. If the entry is missing, check that the plugin is enabled in Settings > Plugins, then restart the app.

For the full walkthrough, refer to [Inspect Workloads in Headlamp](https://github.com/dsx-ai-factory/workload-map/blob/main/docs/observability/inspect-workloads-in-headlamp.md).

## Prerequisites

- The Headlamp desktop app, connected to a cluster. The in-cluster deployment of Headlamp is not covered yet.
- Read access to the workloads you want to see, and to the `Karta` resources if the CRD is installed.

## Install

The plugin is installed in the Headlamp desktop app on macOS, Linux, and Windows.

### From the Plugin Catalog

1. Open the Headlamp desktop app.
2. Go to Settings > Plugins.
3. Search for "Workload Map" and select Install.
4. Quit and reopen the app. Headlamp reads its plugin directory only at startup.

By default the Plugin Catalog lists only official and verified plugins. If Workload Map does not appear in the search, turn off those two filters in the Plugin Catalog settings.

### From a release tarball

1. Download the plugin tarball and its SHA256 checksum from the GitHub Releases page of this repository, and verify the checksum.
2. Extract the tarball into the Headlamp plugins directory, so that a `workload-map` folder sits directly inside it:

   | System | Plugins directory |
   | --- | --- |
   | macOS | `~/Library/Application Support/Headlamp/plugins` |
   | Linux | `~/.config/Headlamp/plugins` |
   | Windows | `%APPDATA%\Headlamp\Config\plugins` |

3. Quit and reopen the app.

To upgrade or downgrade, install the tarball of the version you want. The plugin keeps no state, so there is nothing to migrate.

### From a clone

To build the plugin from source and run it with live rebuilds, refer to [Development](#development).

## Known limitations

- The plugin targets the Headlamp desktop app. The in-cluster deployment of Headlamp is not covered.
- The plugin works per cluster. It does not total or merge workloads across clusters, and the Definitions page lists each definition once per cluster.
- The plugin only reads. It does not edit, scale, or delete workloads.
- The engine evaluates every workload in the browser on one thread, so very large clusters can feel slow.

## Experimental definitions

Definitions with `spec.experimental: true` are excluded by default, from both
the catalog and the cluster. To include them, open Settings > Plugins > Workload Map,
enable "Enable experimental definitions", and save. Headlamp stores this
setting in the current browser profile. Disabling it removes their workloads
from the table.

## Development

Requires Node.js >= 22, npm, and Go (for the WebAssembly build).

```bash
make karta-wasm   # from the repository root; builds karta-wasm/karta.wasm + karta-wasm/wasm_exec.js
npm install
npm start
```

`npm start` watches `src/` and rebuilds the plugin bundle on change, copying
in the `karta-wasm/` build artifacts (via `extraDist`) into Headlamp's
plugin directory. It does not watch Go source or rerun `make
karta-wasm` for you, after editing `../karta-wasm/main.go`, rerun
`make karta-wasm` from the repository root, then save any file
under `src/` (or restart `npm start`) to pick up the new binary.

Headlamp only reads its plugin directory at startup, so after the very first
install, or whenever the set of files in Headlamp's plugin directory
(`~/Library/Application Support/Headlamp/plugins/workload-map` on macOS,
`~/.config/Headlamp/plugins/workload-map` on Linux) changes (not just their
contents), fully quit and reopen the Headlamp desktop app to pick it up. It
does not hot-reload plugins.

Lint, type-check, and test with:

```bash
npm run lint
npm run tsc
npm run test
```

### How the WASM engine is built and loaded

[`karta-wasm/`](https://github.com/dsx-ai-factory/workload-map/tree/main/karta-wasm) (repository root, a sibling of this
directory) is a separate Go module compiled to WebAssembly
(`GOOS=js GOARCH=wasm`) and shipped as a plugin asset via the
`headlamp.extraDist` entry in `package.json`, which points at
`../karta-wasm/karta.wasm` and `../karta-wasm/wasm_exec.js`. It lives
outside `headlamp-plugin/` so it can be reused by other consumers later
without being tied to this specific plugin. At runtime, `src/lib/engine.ts`
fetches `wasm_exec.js` and `karta.wasm` from wherever Headlamp served this
plugin from and instantiates the module in the browser, see `src/lib/engine.ts`
for the details.

### CI

The `headlamp-plugin-ci` job in `.github/workflows/ci.yaml` runs on every
push/PR to `main`/`v0.*`, regardless of which files changed. It runs
`make headlamp-plugin-build` from the repository root, which is:

```bash
make karta-wasm   # go build the WASM module
npm ci
npm run lint
npm run tsc
npm run test
npm run build      # production vite build; extraDist copies karta-wasm/karta.wasm + wasm_exec.js into dist/
```

## License

Apache License 2.0. See the [LICENSE](https://github.com/dsx-ai-factory/workload-map/blob/main/LICENSE) file.

## References

- [Inspect Workloads in Headlamp](https://github.com/dsx-ai-factory/workload-map/blob/main/docs/observability/inspect-workloads-in-headlamp.md)
- [Headlamp plugin development](https://headlamp.dev/docs/latest/development/plugins/)
