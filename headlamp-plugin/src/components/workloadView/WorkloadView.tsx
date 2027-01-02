// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { Link, Loader, SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Alert from '@mui/material/Alert';
import AlertTitle from '@mui/material/AlertTitle';
import MuiLink from '@mui/material/Link';
import { type ReactNode, useMemo } from 'react';
import { useEngineLoad } from '../../hooks/useEngineLoad/useEngineLoad';
import { useKartaDefinitions } from '../../hooks/useKartaDefinitions/useKartaDefinitions';
import {
  groupVersionOf,
  servedKindKey,
  useServedKinds,
} from '../../hooks/useServedKinds/useServedKinds';
import { useWorkloadTree } from '../../hooks/useWorkloadTree/useWorkloadTree';
import type { Definition } from '../../k8s/definitions';
import { gvkKey } from '../../k8s/gvkKey';
import { makeWorkloadClass } from '../../k8s/workloads';
import type { Workload } from '../../lib/karta/karta.types';
import { EngineLoadError } from '../engineLoadError/EngineLoadError';
import { WorkloadHeader } from '../workloadHeader/WorkloadHeader';
import { WorkloadMap } from '../workloadMap/WorkloadMap';
import { WorkloadPods } from '../workloadVitals/WorkloadPods';
import { workloadKey, type WorkloadRef } from './workloadRoute';

// The name and namespace are decoded from the URL and joined into the API
// path and the field selector, so a value that can change either is refused. Not a DNS name check:
// some kinds are named with characters outside it.
const PATH_UNSAFE = /[/\\?#%,=!()]|^\.\.?$/;

// How often the workload is read again. Headlamp stops its watch when a refetch
// interval is set, which is the point: the watch never recovers from an expired
// resource version (410), so a replaced workload would stay hidden behind the
// old one. A fresh list each time cannot go stale that way.
export const REFRESH_INTERVAL_MS = 10_000;

// In the drawer the table is already behind it, so going back closes the drawer
// and leaves the table as it was. Navigating there would clear its filters and
// leave the drawer open over it. The page has no table behind it, so it links.
function BackToWorkloads({ onBack }: { onBack?: () => void }) {
  if (onBack) {
    return (
      <MuiLink component="button" type="button" onClick={onBack}>
        Back to workloads
      </MuiLink>
    );
  }
  return <Link routeName="workload-map-workloads">Back to workloads</Link>;
}

// Every state that is not the workload ends the same way: what is wrong, and
// the way back.
function ViewAlert({
  severity = 'warning',
  title,
  onBack,
  children,
}: {
  severity?: 'warning' | 'error';
  title: string;
  onBack?: () => void;
  children: ReactNode;
}) {
  return (
    <SectionBox>
      <Alert severity={severity}>
        <AlertTitle>{title}</AlertTitle>
        {children}
        <br />
        <BackToWorkloads onBack={onBack} />
      </Alert>
    </SectionBox>
  );
}

// Resolves what the reference names (the definition, then what the cluster
// serves) before mounting the part that reads the workload, because a hook
// cannot be called against a class that is not known yet. The page and the
// drawer render this same view: only where the reference comes from differs.
export function WorkloadView({
  workload: ref,
  onBack,
}: {
  workload: WorkloadRef;
  // Set where the view is a drawer: closes it. Without it the view is a page.
  onBack?: () => void;
}) {
  const { error: engineError, attempt: engineAttempt, retry: retryEngine } = useEngineLoad();
  const {
    definitions,
    loading: definitionsLoading,
    error: definitionsError,
    statusPending,
  } = useKartaDefinitions(ref.cluster, engineAttempt);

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

  // The definitions come from the engine, so without it nothing here can be
  // resolved and a missing definition would be the wrong thing to report.
  if (engineError) {
    return (
      <SectionBox>
        <EngineLoadError error={engineError} onRetry={retryEngine} />
        <BackToWorkloads onBack={onBack} />
      </SectionBox>
    );
  }

  // The hook reports loading once the catalog is read, before the cluster's Karta
  // CRs arrive. A definition that exists only on the cluster would show as
  // missing, and a catalog one would be swapped for the cluster's mid-view.
  // Waits on the cluster read alone: a failed catalog sets the error too, and
  // must not end the wait while that read is still pending.
  if (
    definitionsLoading ||
    statusPending ||
    (definition && (servedLoading || served === null) && !servedError)
  ) {
    return <Loader title="Loading workload" />;
  }
  if (!definition) {
    return (
      <ViewAlert title="No Karta definition" onBack={onBack}>
        {definitionsError
          ? `Definitions could not be read: ${definitionsError.message}`
          : `No definition describes ${ref.kind} (${ref.group ? `${ref.group}/` : ''}${
              ref.version
            }).`}
      </ViewAlert>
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
      <ViewAlert title={discoveryFailure ? 'Discovery failed' : 'Kind not served'} onBack={onBack}>
        {discoveryFailure
          ? `Discovery failed on cluster ${ref.cluster}: ${discoveryFailure}`
          : `Cluster ${ref.cluster} does not serve ${ref.kind}.`}
      </ViewAlert>
    );
  }

  if (PATH_UNSAFE.test(ref.name) || PATH_UNSAFE.test(ref.namespace)) {
    return (
      <ViewAlert title="Invalid workload reference" onBack={onBack}>
        The workload name or namespace in the address contains characters that are not allowed.
      </ViewAlert>
    );
  }

  // Headlamp drops a namespace the cluster does not allow from a list request,
  // and a request left with none lists every namespace. Decided before the
  // part that reads the workload is mounted, since a hook cannot be skipped.
  const allowedNamespaces = K8s.cluster.getAllowedNamespaces(ref.cluster);
  if (
    servedKind.namespaced &&
    allowedNamespaces.length > 0 &&
    !allowedNamespaces.includes(ref.namespace)
  ) {
    return (
      <ViewAlert title="Namespace not allowed" onBack={onBack}>
        {`Namespace ${ref.namespace} is not in the allowed namespaces of cluster ${ref.cluster}, so ${ref.kind} ${ref.name} cannot be read.`}
      </ViewAlert>
    );
  }

  return (
    <WorkloadDetail
      // Status is state of one workload: without a key, a route change keeps
      // the previous workload's phases until the new evaluation lands, and
      // never replaces them when both share a resourceVersion. The kind is part
      // of the identity: two kinds can hold the same namespace and name.
      key={workloadKey(ref)}
      cluster={ref.cluster}
      namespace={ref.namespace}
      name={ref.name}
      definition={definition}
      plural={servedKind.plural}
      namespaced={servedKind.namespaced}
      onBack={onBack}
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
  onBack?: () => void;
}

function WorkloadDetail({
  cluster,
  namespace,
  name,
  definition,
  plural,
  namespaced,
  onBack,
}: WorkloadDetailProps) {
  const { group, version, kind } = definition.rootKind;
  const ResourceClass = useMemo(
    () => makeWorkloadClass({ group, version, kind }, plural, namespaced),
    [group, version, kind, plural, namespaced]
  );

  // A list, not a get: the single-object watch ignores a re-created workload
  // and keeps a deleted one, so the header would show the old UID and status. A
  // list is matched by name and returns whatever exists now, polled at an
  // interval so an expired watch cannot leave an old workload on screen. The
  // field selector narrows the request to the name, and the item is then picked
  // by exact name and namespace, in case the request was wider than asked.
  const [items, error] = ResourceClass.useList({
    cluster,
    namespace: namespaced ? namespace : undefined,
    fieldSelector: `metadata.name=${name}`,
    refetchInterval: REFRESH_INTERVAL_MS,
  });
  const item = items?.find(
    candidate =>
      candidate.metadata?.name === name &&
      (!namespaced || candidate.metadata?.namespace === namespace)
  );

  const workload = item?.jsonData as Workload | undefined;
  const { tree, error: treeError } = useWorkloadTree(definition, workload);
  const status = useMemo(
    () => ({
      phases: tree?.Status?.Phases ?? [],
      error: treeError,
      // Until the tree is built or has failed, the phases say nothing yet.
      pending: !tree && !treeError,
    }),
    [tree, treeError]
  );
  const mapRoot = useMemo(
    () => ({
      name,
      kind,
      namespace: namespaced ? namespace : undefined,
      phases: status.phases,
      statusError: status.error,
    }),
    [name, kind, namespaced, namespace, status.phases, status.error]
  );

  // Not the hook's isLoading: Headlamp's list query has a placeholder, so that
  // flag is false for the whole first fetch. The items stay null until the list
  // arrives, and a loaded list is never null.
  if (items === null && !error) {
    return <Loader title="Loading workload" />;
  }
  // Both are a failed read, but they ask the user for different things: a
  // missing workload is gone or mistyped, a denied one needs a permission. A
  // list that came back empty is a missing workload, not an error. A denied
  // read wins over a cached item, which the SDK returns beside the error: the
  // user can no longer read the workload, so its old status must not stay.
  const forbidden = error?.status === 401 || error?.status === 403;
  if (!item || forbidden) {
    const notFound = !error || error.status === 404;
    const title = forbidden
      ? 'Access denied'
      : notFound
      ? 'Workload not found'
      : 'Unable to read workload';
    const where = `${kind} ${namespace ? `${namespace}/` : ''}${name}`;
    return (
      <ViewAlert severity={forbidden ? 'error' : 'warning'} title={title} onBack={onBack}>
        {forbidden
          ? `You are not allowed to read ${where} on cluster ${cluster}.`
          : notFound
          ? `${where} does not exist on cluster ${cluster}. It may have been deleted.`
          : error?.message}
      </ViewAlert>
    );
  }

  return (
    <>
      {error && (
        <SectionBox>
          <Alert severity="warning">
            <AlertTitle>Could not refresh</AlertTitle>
            Showing the last known state. {error.message}
          </Alert>
        </SectionBox>
      )}
      <WorkloadHeader
        workload={item}
        cluster={cluster}
        onClose={onBack}
        definition={definition}
        plural={plural}
        phases={status.pending ? undefined : status.phases}
        statusError={status.error}
      >
        <WorkloadPods
          cluster={cluster}
          namespace={namespaced ? namespace : undefined}
          definition={definition}
          workload={workload as Workload}
          tree={tree}
          treeError={treeError}
          creationTimestamp={item.metadata?.creationTimestamp}
          phases={status.phases}
          statusError={status.error}
          statusPending={status.pending}
        />
      </WorkloadHeader>
      <WorkloadMap tree={tree} treeError={treeError} root={mapRoot} />
    </>
  );
}
