// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// The same rules as the plugin, so the tool's code is held to one standard.
module.exports = {
  root: true,
  extends: ['@headlamp-k8s', 'prettier'],
  ignorePatterns: ['node_modules', '.artifacts', 'playwright-report', 'test-results'],
};
