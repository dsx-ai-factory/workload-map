// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { type ChildProcess, spawn } from 'node:child_process';
import { log } from './logger.js';

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  input?: string;
  // When true a non-zero exit is returned instead of thrown.
  allowFailure?: boolean;
  // Streams the child's output to the terminal, for long steps.
  inherit?: boolean;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

const running = new Set<ChildProcess>();
let interrupted = false;
let stop = new AbortController();

// Aborted by an interrupt, so a wait that polls with fetch, which starts no
// child process, also ends.
export function runSignal(): AbortSignal {
  return stop.signal;
}

// Each child runs in its own process group, so a Ctrl-C, which the terminal
// sends to its whole foreground group, reaches only this process. This process
// then decides what stops: a teardown that is running is left to finish. The
// group is signalled, so the programs a child starts, such as kind's docker
// calls, stop with it.
function stopChild(child: ChildProcess): void {
  try {
    process.kill(-(child.pid ?? 0), 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
}

// A second Ctrl-C ends this process at once; its children must not outlive it.
process.on('exit', () => {
  for (const child of running) {
    stopChild(child);
  }
});

// Stops what is running and makes every later run fail at once, so the step
// that is awaited ends and its caller can clean up.
export function interrupt(): void {
  interrupted = true;
  stop.abort();
  for (const child of running) {
    stopChild(child);
  }
}

// Lets the cleanup that follows an interrupt run its own commands.
export function resumeRuns(): void {
  interrupted = false;
  stop = new AbortController();
}

// Runs a program without a shell, so arguments are never parsed or expanded.
export function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  if (interrupted) {
    return Promise.reject(new Error(`interrupted before ${command} ${args[0] ?? ''}`.trim()));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: true,
    });
    running.add(child);
    let stdout = '';
    let stderr = '';
    // Decodes across chunks, so a character split between two chunks stays whole.
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      if (options.inherit) log.output('stdout', chunk);
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
      if (options.inherit) log.output('stderr', chunk);
    });
    child.on('error', reject);
    // A child that exits early closes the pipe. Its exit code reports the
    // failure, so the write error adds nothing.
    child.stdin?.on('error', () => {});
    child.on('close', code => {
      running.delete(child);
      if (options.inherit) log.endOutput();
      const result = { stdout, stderr, code: code ?? 1 };
      if (result.code !== 0 && !options.allowFailure) {
        reject(
          new Error(
            `${command} ${args.join(' ')} exited with ${result.code}\n${
              stderr.trim() || stdout.trim()
            }`
          )
        );
        return;
      }
      resolve(result);
    });
    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    }
  });
}
