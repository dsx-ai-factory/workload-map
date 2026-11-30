// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Link, Loader, SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Alert from '@mui/material/Alert';
import AlertTitle from '@mui/material/AlertTitle';
import { useMemo } from 'react';
import { useKartaDefinitions } from '../../hooks/useKartaDefinitions/useKartaDefinitions';
import {
  groupVersionOf,
  servedKindKey,
  useServedKinds,
} from '../../hooks/useServedKinds/useServedKinds';
import { useWorkloadPhases } from '../../hooks/useWorkloadPhases/useWorkloadPhases';
import type { Definition } from '../../lib/karta/definitions';
import { gvkKey } from '../../lib/karta/gvkKey';
import type { Workload } from '../../lib/karta/karta.types';
import { makeWorkloadClass } from '../../lib/karta/workloads';
import { WorkloadHeader } from '../workloadHeader/WorkloadHeader';
import type { WorkloadRef } from './workloadRoute';

// The name and namespace are decoded from the URL and joined into the API
// path, so a value that can change the path is refused. Not a DNS name check:
// some kinds are named with characters outside it.
const PATH_UNSAFE = /[/\\?#%]|^\.\.?$/;

function BackToWorkloads() {
  return <Link routeName="karta-workloads">Back to workloads</Link>;
}

// Resolves what the reference names (the definition, then what the cluster
// serves) before mounting the part that reads the workload, because a hook
// cannot be called against a class that is not known yet. The page and the
// drawer render this same view: only where the reference comes from differs.
export function WorkloadView({ workload: ref }: { workload: WorkloadRef }) {
  const {
    definitions,
    loading: definitionsLoading,
    error: definitionsError,
    clusterLoading,
  } = useKartaDefinitions(ref.cluster);
  // The hook reports loading once the catalog is read, before the cluster's
  // Karta CRs arrive. A definition that exists only on the cluster would show
  // as missing, and a catalog one would be swapped for the cluster's mid-view.
  // Waits on the cluster read alone: a failed catalog sets the error too, and
  // must not end the wait while that read is still pending.

  const refKey = gvkKey(ref);
  const definition = definitions.find(candidate => gvkKey(candidate.rootKind) === refKey);
  // The definition is rebuilt every render, so the request is keyed on the kind
  // it names, which is the one the route names.
  const hasDefinition = !!definition;
  const requested = useMemo(
    () => (hasDefinition ? [{ group: ref.group, version: ref.version, kind: ref.kind }] : []),
    [hasDefinition, ref.group, ref.version, ref.kind]
  );
  const {
    served,
    failedGroupVersions,
    loading: servedLoading,
    error: servedError,
  } = useServedKinds(ref.cluster, requested);

  if (
    definitionsLoading ||
    clusterLoading ||
    (definition && (servedLoading || served === null) && !servedError)
  ) {
    return <Loader title="Loading workload" />;
  }
  if (!definition) {
    return (
      <SectionBox>
        <Alert severity="warning">
          <AlertTitle>No Karta definition</AlertTitle>
          {definitionsError
            ? `Definitions could not be read: ${definitionsError.message}`
            : `No definition describes ${ref.kind} (${ref.group ? `${ref.group}/` : ''}${
                ref.version
              }).`}
          <br />
          <BackToWorkloads />
        </Alert>
      </SectionBox>
    );
  }
  const servedKind = served?.get(servedKindKey(ref.group, ref.version, ref.kind));
  if (!servedKind) {
    // A group that is listed but did not answer is not the same as one the
    // cluster does not serve, and only the first is worth retrying.
    const groupVersion = groupVersionOf(ref.group, ref.version);
    const discoveryFailure =
      servedError?.message ??
      (failedGroupVersions.has(groupVersion) ? `discovery failed for ${groupVersion}` : null);
    return (
      <SectionBox>
        <Alert severity="warning">
          <AlertTitle>{discoveryFailure ? 'Discovery failed' : 'Kind not served'}</AlertTitle>
          {discoveryFailure
            ? `Discovery failed on cluster ${ref.cluster}: ${discoveryFailure}`
            : `Cluster ${ref.cluster} does not serve ${ref.kind}.`}
          <br />
          <BackToWorkloads />
        </Alert>
      </SectionBox>
    );
  }

  if (PATH_UNSAFE.test(ref.name) || PATH_UNSAFE.test(ref.namespace)) {
    return (
      <SectionBox>
        <Alert severity="warning">
          <AlertTitle>Invalid workload reference</AlertTitle>
          The workload name or namespace in the address contains characters that are not allowed.
          <br />
          <BackToWorkloads />
        </Alert>
      </SectionBox>
    );
  }

  return (
    <WorkloadDetail
      // Status is state of one workload: without a key, a route change keeps
      // the previous workload's phases until the new evaluation lands, and
      // never replaces them when both share a resourceVersion. The kind is part
      // of the identity: two kinds can hold the same namespace and name.
      key={`${ref.cluster}/${ref.group}/${ref.version}/${ref.kind}/${ref.namespace}/${ref.name}`}
      cluster={ref.cluster}
      namespace={ref.namespace}
      name={ref.name}
      definition={definition}
      plural={servedKind.plural}
      namespaced={servedKind.namespaced}
    />
  );
}

interface WorkloadDetailProps {
  cluster: string;
  namespace: string;
  name: string;
  definition: Definition;
  plural: string;
  namespaced: boolean;
}

function WorkloadDetail({
  cluster,
  namespace,
  name,
  definition,
  plural,
  namespaced,
}: WorkloadDetailProps) {
  const { group, version, kind } = definition.rootKind;
  const ResourceClass = useMemo(
    () => makeWorkloadClass({ group, version, kind }, plural, namespaced),
    [group, version, kind, plural, namespaced]
  );

  // Watches the object, so the header follows it without a refresh.
  const [item, error] = ResourceClass.useGet(name, namespaced ? namespace : undefined, {
    cluster,
  });

  const workload = item?.jsonData as Workload | undefined;
  const status = useWorkloadPhases(definition, workload);

  // Both are a failed read, but they ask the user for different things: a
  // missing workload is gone or mistyped, a denied one needs a permission.
  if (error && !item) {
    const forbidden = error.status === 401 || error.status === 403;
    const notFound = error.status === 404;
    return (
      <SectionBox>
        <Alert severity={forbidden ? 'error' : 'warning'}>
          <AlertTitle>
            {forbidden
              ? 'Access denied'
              : notFound
              ? 'Workload not found'
              : 'Unable to read workload'}
          </AlertTitle>
          {forbidden
            ? `You are not allowed to read ${kind} ${
                namespace ? `${namespace}/` : ''
              }${name} on cluster ${cluster}.`
            : notFound
            ? `${kind} ${
                namespace ? `${namespace}/` : ''
              }${name} does not exist on cluster ${cluster}. It may have been deleted.`
            : error.message}
          <br />
          <BackToWorkloads />
        </Alert>
      </SectionBox>
    );
  }
  if (!item) {
    return <Loader title="Loading workload" />;
  }

  return (
    <WorkloadHeader
      workload={item}
      definition={definition}
      plural={plural}
      phases={status.phases}
      statusError={status.error}
    />
  );
}
