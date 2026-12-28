---
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation
title: Inspect Workloads in Headlamp
sidebar-title: Inspect Workloads in Headlamp
description: Learn how to use the Workload Map plugin for Headlamp to list the workloads of any type in a cluster with a normalized status.
---

[Headlamp](https://headlamp.dev) is an extensible Kubernetes UI. The Workload Map plugin adds a Workloads page to Headlamp. The page lists the workloads of every type that has a definition, in one table, with a normalized status.

The plugin has no server-side component. It runs the Workload Map engine in your browser, compiled to WebAssembly, and it reads the cluster through Headlamp with your own credentials.

## Prerequisites

- The Headlamp desktop app, connected to a cluster. The plugin targets the desktop app.
- The plugin running in Headlamp. For more information, refer to [Run the Plugin from a Clone](#run-the-plugin-from-a-clone).
- Read access to the workloads that you want to see.

The Karta Operator is not required. The plugin uses the definitions in the built-in catalog, and the `Karta` definitions in the cluster when the CRD is installed.

## Open the Workloads Page

In the Headlamp sidebar, select **Workload Map** > **Workloads**. The page is at the `/workload-map/workloads` route.

The table lists the workloads in the namespaces and clusters that you selected in Headlamp. A workload appears in the table when two conditions hold:

- A definition covers its type. The plugin merges the `Karta` definitions in the cluster with the built-in catalog. A definition in the cluster overrides a catalog definition for the same group, version, and kind.
- The cluster serves its type. The plugin asks the API server which types it serves, and it lists only those.

The table has the following columns:

| Column | Shows |
| --- | --- |
| Workload | The name of the workload. |
| Type | The kind of the workload. |
| Namespace | The namespace of the workload. |
| Status | The normalized status of the workload, as one chip for each matching status. |
| Age | The time since the workload was created. |
| Cluster | The cluster of the workload. The column appears only when you select more than one cluster. |
| Components | The number of components of the workload. The column is hidden by default. |

## Read the Status

The Status column shows the normalized statuses that match the workload. A workload can match more than one status at the same time, so a row can show more than one chip. The chips of a row appear from the most to the least severe:

| Status | Chip style |
| --- | --- |
| `Failed` | Error |
| `Degraded` | Warning |
| `Suspending` | Warning |
| `Resuming` | Neutral |
| `Suspended` | Neutral |
| `Initializing` | Neutral |
| `Running` | Success |
| `Completed` | Neutral |
| `Undefined` | Neutral |

When you sort the table by status, the sort uses the most severe status of each row.

If the plugin cannot compute the status of a workload, the row shows an `Unavailable` chip, and the reason appears when you point at it.

If the engine fails to load, the Workloads page, the Definitions page, and the workload view show an error in place of their content. The error says that the engine failed to load, shows the underlying message, and has a **Retry** button that loads the engine again.

The page also shows a warning when it cannot read a cluster or a type, or when it has partial results for a cluster. The other rows stay in the table.

## Filter the Table

The following columns have filters:

- Workload. A filter on the name.
- Type, Namespace, Status, and Cluster. A multi-select filter on the values.

For the Status filter, a row matches when it has any of the selected statuses.

## Include Experimental Definitions

A definition with `spec.experimental: true` is excluded by default, from both the catalog and the cluster. To include experimental definitions, open **Settings** > **Plugins** > **workload-map**, turn on **Enable experimental definitions**, and save. Headlamp stores this setting in the profile of your current browser. If you turn the setting off, the workloads of experimental definitions leave the table.

<Note title="Setting in newer builds">
The experimental setting is available in builds after v0.3.0.
</Note>

## Run the Plugin from a Clone

To run the plugin in Headlamp, build it from a clone of the repository. You need Node.js 22 or later, npm, and Go. Go builds the WebAssembly engine.

1. From the root of the repository, build the engine:

   ```bash
   make karta-wasm
   ```

   The command builds `karta-wasm/karta.wasm` and `karta-wasm/wasm_exec.js`.

2. From the `headlamp-plugin` directory, install the dependencies and start the plugin:

   ```bash
   npm install
   npm start
   ```

   The `npm start` command watches `src/` and rebuilds the plugin when a file changes. It copies the build files of `karta-wasm/` into the plugin directory of Headlamp.

Headlamp reads its plugin directory only at startup. After the first install, and whenever the set of files in the plugin directory changes, quit the Headlamp desktop app and open it again. Headlamp does not reload plugins while it runs. The plugin directory is `~/Library/Application Support/Headlamp/plugins/workload-map` on macOS and `~/.config/Headlamp/plugins/workload-map` on Linux.

If you edit `karta-wasm/main.go`, run `make karta-wasm` from the root of the repository again. Then save any file in `src/`, or restart `npm start`, to load the new binary. `npm start` does not watch the Go source.

## Next Steps

- To learn how the engine evaluates a definition, refer to [Core Concepts](../about/core-concepts.md).
- To list the definitions that the plugin can use, refer to the [Catalog of Definitions](../reference/catalog-of-definitions.md).
- To see the same information in a terminal, refer to [Inspect Workloads with the CLI](inspect-workloads-with-the-cli.md).
