// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Text the plugin shows that the tests of both flows look for. A change to the
// plugin's wording is then one edit here.
export const TEXTS = {
  catalogBanner: 'Showing definitions from the embedded catalog',
  operatorHint: /operator may not be running/,
};

// The alert for one kind whose list failed. Without a reason it matches any
// failure of that kind, to check that none is shown.
export function listFailed(kind: string, reason?: string): RegExp {
  return new RegExp(reason ? `Unable to list ${kind} .*: .*${reason}` : `Unable to list ${kind} `);
}
