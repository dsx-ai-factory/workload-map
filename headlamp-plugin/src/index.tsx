// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import {
  registerPluginSettings,
  registerRoute,
  registerSidebarEntry,
} from '@kinvolk/headlamp-plugin/lib';
import { Settings } from './components/settings/Settings';
import { WORKLOAD_ROUTE_NAME, WORKLOAD_ROUTE_PATH } from './components/workloadView/workloadRoute';
import { DefinitionsPage } from './pages/definitionsPage/DefinitionsPage';
import { WorkloadPage } from './pages/workloadPage/WorkloadPage';
import { WorkloadsPage } from './pages/workloadsPage/WorkloadsPage';

registerPluginSettings('workload-map', Settings, true);

registerSidebarEntry({
  parent: null,
  name: 'workload-map',
  label: 'Workload Map',
  icon: 'mdi:graph-outline',
});

registerSidebarEntry({
  parent: 'workload-map',
  name: 'workload-map-workloads',
  label: 'Workloads',
  url: '/workload-map/workloads',
});

registerRoute({
  path: '/workload-map/workloads',
  sidebar: 'workload-map-workloads',
  name: 'workload-map-workloads',
  exact: true,
  component: WorkloadsPage,
});

registerRoute({
  path: WORKLOAD_ROUTE_PATH,
  sidebar: 'workload-map-workloads',
  name: WORKLOAD_ROUTE_NAME,
  exact: true,
  component: WorkloadPage,
});

registerSidebarEntry({
  parent: 'workload-map',
  name: 'workload-map-definitions',
  label: 'Definitions',
  url: '/workload-map/definitions',
});

registerRoute({
  path: '/workload-map/definitions',
  sidebar: 'workload-map-definitions',
  name: 'workload-map-definitions',
  exact: true,
  component: DefinitionsPage,
});
