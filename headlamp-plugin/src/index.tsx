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

registerPluginSettings('karta', Settings, true);

registerSidebarEntry({
  parent: null,
  name: 'karta',
  label: 'Karta',
  icon: 'mdi:graph-outline',
});

registerSidebarEntry({
  parent: 'karta',
  name: 'karta-workloads',
  label: 'Workloads',
  url: '/karta/workloads',
});

registerRoute({
  path: '/karta/workloads',
  sidebar: 'karta-workloads',
  name: 'karta-workloads',
  exact: true,
  component: WorkloadsPage,
});

registerRoute({
  path: WORKLOAD_ROUTE_PATH,
  sidebar: 'karta-workloads',
  name: WORKLOAD_ROUTE_NAME,
  exact: true,
  component: WorkloadPage,
});

registerSidebarEntry({
  parent: 'karta',
  name: 'karta-definitions',
  label: 'Definitions',
  url: '/karta/definitions',
});

registerRoute({
  path: '/karta/definitions',
  sidebar: 'karta-definitions',
  name: 'karta-definitions',
  exact: true,
  component: DefinitionsPage,
});
