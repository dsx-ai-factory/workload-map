// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { format } from 'node:util';
import type { Logger } from 'winston';
import type TransportType from 'winston-transport';

// Loaded with Node's CommonJS require. Through Playwright's ESM loader hooks,
// Node 22 fails on a circular require inside winston's async dependency
// ("Unexpected module status 3"), so the test process could not load it.
const require = createRequire(import.meta.url);
const {
  createLogger,
  format: formats,
  transports,
} = require('winston') as typeof import('winston');
const Transport = require('winston-transport') as typeof TransportType;

// "output" is a line of a child process's output, such as kind's. The child's
// output already reaches the terminal as it streams, so only the file gets it.
const levels = { error: 0, warn: 1, info: 2, output: 3 };

// Writes each line at once. winston's own file transport writes later, so a
// line logged just before process.exit, as on a Ctrl-C, would be lost.
class SyncFileTransport extends Transport {
  constructor(private readonly path: string) {
    super();
  }

  override log(info: { level: string; message: unknown; timestamp?: string }, next: () => void) {
    const prefix = `${info.timestamp} ${info.level.toUpperCase().padEnd(6)} `;
    const lines = String(info.message)
      .split('\n')
      .map(line => prefix + line)
      .join('\n');
    try {
      appendFileSync(this.path, `${lines}\n`);
    } catch {
      // A log file that cannot be written must not fail the command.
    }
    next();
  }
}

// The console gets the message alone, as before the logger: info on stdout,
// warnings and errors on stderr.
const logger: Logger = createLogger({
  levels,
  level: 'output',
  transports: [
    new transports.Console({
      level: 'info',
      stderrLevels: ['error', 'warn'],
      // The title of a log file is for the file only.
      format: formats.combine(
        formats(info => (info.fileOnly ? false : info))(),
        formats.printf(info => String(info.message))
      ),
    }),
  ],
});

let fileTransport: TransportType | undefined;
// A child's output arrives in chunks that can end mid-line. The rest of a line
// waits here, per stream, so each line of the file gets one prefix.
const partial = { stdout: '', stderr: '' };

// Starts the log file of this command, replacing the one of its last run.
// Before it is called, as in the unit tests, the logger writes to the console
// only.
export function logToFile(path: string, title: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  if (fileTransport) {
    logger.remove(fileTransport);
  }
  partial.stdout = '';
  partial.stderr = '';
  fileTransport = new SyncFileTransport(path);
  fileTransport.format = formats.timestamp();
  logger.add(fileTransport);
  logger.log('info', title, { fileOnly: true });
}

// Writes each message to the console and to the log file, with a time and a
// level in the file.
export const log = {
  info(...args: unknown[]): void {
    logger.log('info', format(...args));
  },
  warn(...args: unknown[]): void {
    logger.log('warn', format(...args));
  },
  error(...args: unknown[]): void {
    logger.log('error', format(...args));
  },
  // The output of a child process streamed to the terminal, such as kind's.
  output(stream: 'stdout' | 'stderr', chunk: string): void {
    process[stream].write(chunk);
    const text = partial[stream] + chunk;
    const end = text.lastIndexOf('\n');
    partial[stream] = text.slice(end + 1);
    if (end >= 0) {
      logger.log('output', text.slice(0, end));
    }
  },
  // Writes what a child left after its last newline, so it is not lost and
  // the next child's output does not join it.
  endOutput(): void {
    for (const stream of ['stdout', 'stderr'] as const) {
      if (partial[stream]) {
        logger.log('output', partial[stream]);
        partial[stream] = '';
      }
    }
  },
};
