// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useParams } from 'react-router-dom';
import {
  fromWorkloadRouteParams,
  type WorkloadRouteParams,
} from '../../components/workloadView/workloadRoute';
import { WorkloadView } from '../../components/workloadView/WorkloadView';

// Route target for /workload-map/workloads/:clusterName/:group/:version/:kind/:namespace/:name.
export function WorkloadPage() {
  const workload = fromWorkloadRouteParams(useParams<WorkloadRouteParams>());
  // The route stays mounted between workloads. Discovery is per cluster and is
  // cleared in an effect, so a view kept across a cluster change would read the
  // previous cluster's answers with the new cluster for one render.
  return <WorkloadView key={workload.cluster} workload={workload} />;
}
