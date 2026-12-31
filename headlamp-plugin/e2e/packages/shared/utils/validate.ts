// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Names reach docker and kind arguments and a Dockerfile, so each is held to a
// strict pattern when a config file is loaded.
export const NAME = /^[a-z0-9][a-z0-9-]*$/;
export const IMAGE = /^[a-z0-9][a-z0-9./_-]*$/;
export const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const DIGEST = /^sha256:[0-9a-f]{64}$/;
// A path under the repository: no '..' segment can lead out of it.
export const PATH = /^(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9][A-Za-z0-9._/-]*$/;
// A scenario cluster name is a Headlamp context name, which can hold a slash. It
// is written only through a serializer, never into a command or a Dockerfile.
export const CONTEXT_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
export const KIND = /^[A-Z][A-Za-z0-9]*$/;

export function fail(file: string, message: string): never {
  throw new Error(`${file}: ${message}`);
}

export function record(file: string, value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(file, `${path} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

export function text(file: string, value: unknown, path: string, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    fail(file, `${path} must match ${pattern}`);
  }
  return value;
}

// A missing list is empty; anything else that is not a list is an error.
export function list(file: string, value: unknown, path: string): unknown[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    fail(file, `${path} must be a list`);
  }
  return value;
}

export function flag(file: string, value: unknown, path: string, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'boolean') {
    fail(file, `${path} must be true or false`);
  }
  return value;
}

// A whole number from min to max. A missing value takes the fallback, when the
// caller gives one.
export function integer(
  file: string,
  value: unknown,
  path: string,
  [min, max]: [number, number],
  fallback?: number
): number {
  const number = value === undefined ? fallback : value;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max) {
    fail(file, `${path} must be a whole number from ${min} to ${max}`);
  }
  return number;
}
