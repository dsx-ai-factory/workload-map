// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Icon } from '@iconify/react';
import { Activity, K8s } from '@kinvolk/headlamp-plugin/lib';
import type { MouseEvent } from 'react';
import { useSelector } from 'react-redux';
import { RouteLink } from '../routeLink/RouteLink';
import {
  toWorkloadRouteParams,
  WORKLOAD_ROUTE_NAME,
  workloadKey,
  type WorkloadRef,
} from '../workloadView/workloadRoute';
import { WorkloadView } from '../workloadView/WorkloadView';

// Always a link to the detail page, so the browser keeps "Copy Link Address" and
// "Open Link in New Tab". When the user has enabled Headlamp's detail drawer, a
// plain click opens the drawer instead, as Headlamp's own resource links do. A
// click with a modifier key, or a middle click, is left to the browser so a new
// tab still opens: Headlamp's own links take those over too.
export function WorkloadNameLink({ workload }: { workload: WorkloadRef }) {
  const drawerEnabled = useSelector((state: any) => !!state?.drawerMode?.isDetailDrawerEnabled);
  const selectedClusters = K8s.useSelectedClusters();

  // The workload's cluster first, then the rest of the selection, as Headlamp's
  // Link builds it with activeCluster: the page keeps the user's cluster choice.
  const cluster = [workload.cluster, ...selectedClusters.filter(c => c !== workload.cluster)].join(
    '+'
  );

  // Activity dedups on the id, so it carries every field of the identity.
  const id = `karta-workload ${workloadKey(workload)}`;

  const openDrawer = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    Activity.launch({
      id,
      title: `${workload.kind} ${workload.name}`,
      hideTitleInHeader: true,
      location: 'split-right',
      cluster: workload.cluster,
      temporary: true,
      content: <WorkloadView workload={workload} onBack={() => Activity.close(id)} />,
      icon: <Icon icon="mdi:cube-outline" width="100%" height="100%" />,
    });
  };

  return (
    <RouteLink
      routeName={WORKLOAD_ROUTE_NAME}
      params={toWorkloadRouteParams(workload)}
      cluster={cluster}
      onClick={drawerEnabled ? openDrawer : undefined}
    >
      {workload.name}
    </RouteLink>
  );
}
