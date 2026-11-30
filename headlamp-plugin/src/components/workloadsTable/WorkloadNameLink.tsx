// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Icon } from '@iconify/react';
import { Activity } from '@kinvolk/headlamp-plugin/lib';
import { Link } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import MuiLink from '@mui/material/Link';
import { useSelector } from 'react-redux';
import {
  toWorkloadRouteParams,
  WORKLOAD_ROUTE_NAME,
  type WorkloadRef,
} from '../workloadView/workloadRoute';
import { WorkloadView } from '../workloadView/WorkloadView';

// Opens the workload in Headlamp's detail drawer when the user has enabled it,
// as Headlamp's own resource links do, and navigates to the page otherwise.
export function WorkloadNameLink({ workload }: { workload: WorkloadRef }) {
  const drawerEnabled = useSelector((state: any) => !!state?.drawerMode?.isDetailDrawerEnabled);

  if (!drawerEnabled) {
    return (
      <Link
        routeName={WORKLOAD_ROUTE_NAME}
        params={toWorkloadRouteParams(workload)}
        activeCluster={workload.cluster}
      >
        {workload.name}
      </Link>
    );
  }

  return (
    <MuiLink
      component="button"
      type="button"
      onClick={() =>
        Activity.launch({
          // The same fields the address carries: a Kind and a name can repeat
          // across API groups, versions and namespaces.
          id: `karta-workload ${workload.cluster}/${workload.group}/${workload.version}/${workload.kind}/${workload.namespace}/${workload.name}`,
          title: `${workload.kind} ${workload.name}`,
          hideTitleInHeader: true,
          location: 'split-right',
          cluster: workload.cluster,
          temporary: true,
          content: <WorkloadView workload={workload} />,
          icon: <Icon icon="mdi:cube-outline" width="100%" height="100%" />,
        })
      }
    >
      {workload.name}
    </MuiLink>
  );
}
