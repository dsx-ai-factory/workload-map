// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it, vi } from 'vitest';

const { registerRoute, registerSidebarEntry, registerPluginSettings, getKartaWasm } = vi.hoisted(
  () => ({
    registerRoute: vi.fn(),
    registerSidebarEntry: vi.fn(),
    registerPluginSettings: vi.fn(),
    getKartaWasm: vi.fn(() => Promise.resolve({})),
  })
);

// Node 24 exposes its own localStorage, which shadows jsdom's and throws
// unless the process was started with a store file. The page's graph reaches
// Headlamp's redux store, which reads localStorage at import time
// (plugin/pluginConfigSlice.js), so the stub has to exist before that import.
vi.hoisted(() => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, String(value)),
      removeItem: (key: string) => void storage.delete(key),
      clear: () => storage.clear(),
    },
  });
});

vi.mock('@kinvolk/headlamp-plugin/lib', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  registerRoute,
  registerSidebarEntry,
  registerPluginSettings,
}));
// The module production imports, not the barrel: useKartaWasm and kartaUtil
// both reach for lib/karta/karta directly, so mocking the barrel would watch a
// path nothing uses.
vi.mock('./lib/karta/karta', () => ({ getKartaWasm }));

// WorkloadsPage is deliberately not mocked: the point is that nothing in the
// page's import graph loads the engine at module scope either.
import './index';

// Registration happens at import time. Vitest clears mock history before each
// test, so what the import recorded has to be captured here.
const loadCalls = {
  registerRoute: [...registerRoute.mock.calls],
  registerSidebarEntry: [...registerSidebarEntry.mock.calls],
  registerPluginSettings: [...registerPluginSettings.mock.calls],
  getKartaWasm: [...getKartaWasm.mock.calls],
};

describe('plugin registration', () => {
  // The engine is ~19MB, and every Headlamp user would pay for it at startup
  // whether or not they open Karta. The page loads it when it mounts.
  it('does not load the engine when the plugin is registered', () => {
    expect(loadCalls.getKartaWasm).toHaveLength(0);
  });

  it('registers the workloads route and its sidebar entries', () => {
    expect(loadCalls.registerRoute).toContainEqual([
      expect.objectContaining({ path: '/workload-map/workloads', exact: true }),
    ]);
    expect(loadCalls.registerSidebarEntry).toContainEqual([
      expect.objectContaining({ name: 'workload-map-workloads', url: '/workload-map/workloads' }),
    ]);
  });

  it('registers the workload detail route under the workloads sidebar entry', () => {
    expect(loadCalls.registerRoute).toContainEqual([
      expect.objectContaining({
        path: '/workload-map/workloads/:clusterName/:group/:version/:kind/:namespace/:name',
        name: 'workload-map-workload',
        sidebar: 'workload-map-workloads',
        exact: true,
      }),
    ]);
  });

  it('registers settings with Headlamp saving enabled', () => {
    expect(loadCalls.registerPluginSettings).toContainEqual([
      'workload-map',
      expect.any(Function),
      true,
    ]);
  });

  it('registers the definitions route and its sidebar entry', () => {
    expect(loadCalls.registerRoute).toContainEqual([
      expect.objectContaining({ path: '/workload-map/definitions', exact: true }),
    ]);
    expect(loadCalls.registerSidebarEntry).toContainEqual([
      expect.objectContaining({
        name: 'workload-map-definitions',
        url: '/workload-map/definitions',
      }),
    ]);
  });
});
