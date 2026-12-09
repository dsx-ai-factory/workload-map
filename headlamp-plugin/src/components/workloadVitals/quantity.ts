// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// The suffixes a Kubernetes quantity can carry. The binary ones are powers of
// 1024, the decimal ones of 1000, and the lowercase m, u and n are fractions.
const SUFFIXES: Readonly<Record<string, number>> = {
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  '': 1,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
  Pi: 1024 ** 5,
  Ei: 1024 ** 6,
};

// A number, then either a suffix or a decimal exponent, never both.
const QUANTITY = /^([+-]?(?:\d+\.?\d*|\.\d+))(?:([a-zA-Z]{1,2})|[eE]([+-]?\d+))?$/;

// Longer than any real quantity. A cap keeps a hostile value from costing the
// pattern more than a short scan.
const MAX_LENGTH = 64;

// The value of a quantity such as "500m", "2Gi" or "1e3", in its base unit
// (cores for CPU, bytes for memory). Null when the text is not a quantity, so a
// value that cannot be read is never mistaken for zero.
export function parseQuantity(text: string | undefined | null): number | null {
  const trimmed = (text ?? '').trim();
  const match = trimmed.length <= MAX_LENGTH ? QUANTITY.exec(trimmed) : null;
  if (!match) {
    return null;
  }
  const [, digits, suffix, exponent] = match;
  const value = Number(digits);
  const scale = exponent !== undefined ? 10 ** Number(exponent) : SUFFIXES[suffix ?? ''];
  const result = scale === undefined ? NaN : value * scale;
  // An exponent too large for a double gives Infinity, or NaN against zero.
  return Number.isFinite(result) ? result : null;
}
