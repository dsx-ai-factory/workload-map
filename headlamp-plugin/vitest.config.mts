// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// The config "headlamp-plugin test" uses, plus one exclusion: the UI e2e tool
// has its own runner and must not run under jsdom.
// "headlamp-plugin test" takes no options, so the test script runs vitest with
// this file and sets UNDER_TEST, as that command does.
import headlampConfig from '@kinvolk/headlamp-plugin/config/vite.config.mjs';
import { configDefaults, defineConfig, mergeConfig } from 'vitest/config';

export default mergeConfig(
  headlampConfig,
  defineConfig({
    test: {
      exclude: [...configDefaults.exclude, 'e2e/**'],
      env: { UNDER_TEST: 'true' },
    },
  })
);
