// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { useParams } from 'react-router-dom';
import {
  fromWorkloadRouteParams,
  type WorkloadRouteParams,
} from '../../components/workloadView/workloadRoute';
import { WorkloadView } from '../../components/workloadView/WorkloadView';

// Route target for /karta/workloads/:clusterName/:group/:version/:kind/:namespace/:name.
export function WorkloadPage() {
  return <WorkloadView workload={fromWorkloadRouteParams(useParams<WorkloadRouteParams>())} />;
}
