// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { resolve } from 'node:path';
import { type HeadlampTarget, reloadHeadlamp } from '../environment/headlamp-deploy.js';
import { perRunName, type RunRecord, StateStore } from '../environment/run-state.js';
import { logsDir } from '../utils/paths.js';
import { main, parseFlags, SIGNAL_CODES, stopOnSignal } from './command.js';
import { log, logToFile } from './logger.js';

// What every flow keeps under its .artifacts directory.
export function flowFiles(artifactsDir: string): {
  store: StateStore;
  imageContextDir: string;
  kubeconfigPath: string;
} {
  return {
    store: new StateStore(artifactsDir),
    imageContextDir: resolve(artifactsDir, 'image'),
    kubeconfigPath: resolve(artifactsDir, 'headlamp.kubeconfig'),
  };
}

// The per-run names of a flow's Headlamp container and image.
export function headlampNames(prefix: string, runId: string): { container: string; image: string } {
  const container = perRunName(`${prefix}-headlamp`, runId);
  return { container, image: `${container}:local` };
}

// The two commands that work the same in both flows, given the flow's teardown
// and Headlamp target.
export interface Flow {
  store: StateStore;
  teardown: (record: RunRecord) => Promise<void>;
  // Reads config.yaml only when called, so "down" works with a broken config.
  headlampTarget: (runId: string) => HeadlampTarget;
}

// A signal does not stop the teardown, so no docker or kind child is left
// running while state.json still lists what it removes. The command then ends
// with 130, 143 or 129.
async function down({ store, teardown }: Flow): Promise<void> {
  const record = store.open();
  if (!record) {
    log.info('Nothing to remove: no state file.');
    return;
  }
  const stopped = stopOnSignal();
  stopped.cleaningUp();
  try {
    await teardown(record);
    log.info('Removed everything this run created.');
  } catch (error) {
    if (!stopped.signal()) {
      throw error;
    }
    log.error(String(error));
  }
  const signal = stopped.signal();
  if (signal) {
    process.exit(SIGNAL_CODES[signal]);
  }
}

// Rebuilds the plugin and replaces Headlamp on the same address. Everything
// else stays. A failed reload keeps the environment, and "down" removes it. An
// interrupt ends with 130, 143 or 129, as it does for "up".
async function reload({ store, headlampTarget }: Flow, flags: Set<string>): Promise<void> {
  const record = store.requireUp();
  const stopped = stopOnSignal();
  try {
    const port = await reloadHeadlamp({
      record,
      target: headlampTarget(record.runId),
      skipBuild: flags.has('--skip-build'),
    });
    log.info(`Headlamp is ready at http://127.0.0.1:${port}`);
  } finally {
    const signal = stopped.signal();
    if (signal) {
      process.exit(SIGNAL_CODES[signal]);
    }
  }
}

export interface FlowCli {
  workspace: string;
  // What "up" starts and what "reload" keeps, for the usage text.
  upStarts: string;
  reloadKeeps: string;
  up: (flags: Set<string>) => Promise<void>;
  flow: Flow;
}

// The command-line entry point of a flow: up, down and reload.
export async function runFlowCli(cli: FlowCli): Promise<void> {
  const usage = `Usage: npm -w ${cli.workspace} run <up|down|reload> [-- options]

Commands:
  up       build the plugin, ${cli.upStarts}
  down     delete only what the last "up" created
  reload   rebuild the plugin and replace Headlamp, keeping ${cli.reloadKeeps}

Options for up and reload:
  --skip-build   reuse headlamp-plugin/dist instead of building the plugin
Options for up:
  --keep         leave a half-created environment in place when "up" fails
`;
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'up' || command === 'down' || command === 'reload') {
    const flowName = cli.workspace.replace(/^@karta-e2e\//, '');
    logToFile(
      resolve(logsDir(), `${flowName}-${command}.log`),
      `${flowName} ${process.argv.slice(2).join(' ')}`
    );
  }
  const flags = parseFlags(
    rest,
    command === 'up' ? ['--skip-build', '--keep'] : ['--skip-build'],
    usage
  );
  await main(async () => {
    switch (command) {
      case 'up':
        await cli.up(flags);
        break;
      case 'down':
        await down(cli.flow);
        break;
      case 'reload':
        await reload(cli.flow, flags);
        break;
      default:
        log.info(usage);
        process.exitCode = command ? 1 : 0;
    }
  });
}
