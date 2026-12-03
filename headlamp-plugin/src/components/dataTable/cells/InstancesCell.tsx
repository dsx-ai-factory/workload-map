// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Icon } from '@iconify/react';
import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useTheme } from '@mui/material/styles';
import { useContext, useEffect, useId, useMemo, useRef } from 'react';
import type { KindDiscovery, ServedKind } from '../../../hooks/useServedKinds/useServedKinds';
import { isForbidden } from '../../../lib/karta/isForbidden';
import type { GroupVersionKind, Workload } from '../../../lib/karta/karta.types';
import { isRootWorkload, makeWorkloadClass } from '../../../lib/karta/workloads';
import { InstancesErrorContext } from '../../definitions/InstancesErrorContext';
import { InfoNote, InfoTooltip, LoadingDots } from './InfoTooltip';

export interface InstancesCellProps {
  cluster: string;
  kind: GroupVersionKind;
  discovery: KindDiscovery;
}

// The list hook lives in a child that mounts only once the kind is found:
// the Rules of Hooks forbid calling it conditionally here.
export function InstancesCell({ cluster, kind, discovery }: InstancesCellProps) {
  switch (discovery.phase) {
    case 'loading':
      return <LoadingDots reason="Waiting for API discovery on this cluster" />;
    case 'failed':
      return discovery.forbidden ? (
        <InstancesError
          label="Not authorized"
          tooltip="You are not allowed to discover the kinds of this cluster"
          tone="info"
        />
      ) : (
        <InstancesError label="Error" tooltip="Could not discover whether this kind exists" />
      );
    case 'missing':
      return (
        <InfoNote
          label="Not installed"
          tooltip="The workload CRD is not installed on this cluster"
        />
      );
    case 'served':
      // With allowed namespaces, Headlamp lists only those, without an error,
      // so a number here would pass for the cluster total.
      return discovery.served.namespaced && K8s.cluster.getAllowedNamespaces(cluster).length > 0 ? (
        <NamespaceLimitedCount />
      ) : (
        <InstancesCount cluster={cluster} kind={kind} served={discovery.served} />
      );
  }
}

// A 403 is informational, as in Headlamp's own lists: it is the user's
// permissions, not a fault.
function InstancesError({
  label,
  tooltip,
  tone = 'error',
}: {
  label: string;
  tooltip: string;
  tone?: 'error' | 'info';
}) {
  const theme = useTheme();
  return (
    <InfoTooltip
      label={label}
      tooltip={tooltip}
      style={{
        color: theme.palette[tone].main,
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
      }}
    >
      <Icon
        aria-hidden
        icon={tone === 'info' ? 'mdi:lock-outline' : 'mdi:alert-circle-outline'}
        width="1.1rem"
        height="1.1rem"
      />
      {label}
    </InfoTooltip>
  );
}

const COUNT_REFRESH_MS = 60_000;

interface InstancesCountProps {
  cluster: string;
  kind: GroupVersionKind;
  served: ServedKind;
}

function NamespaceLimitedCount() {
  return (
    <InfoTooltip
      label="No count"
      tooltip="This cluster limits Headlamp to specific namespaces, so a cluster-wide count is not available"
    >
      -
    </InfoTooltip>
  );
}

// What the list hook returns beyond its items and error: the completed result
// of each cluster it asked, which names the namespace it was asked for.
function listScope(list: object, cluster: string) {
  const { clusterResults, isLoading, isFetching } = list as {
    clusterResults?: Record<string, { data?: { namespace?: string } | null } | undefined>;
    isLoading?: boolean;
    isFetching?: boolean;
  };
  // The first request reports isFetching while isLoading is still false.
  return {
    completed: clusterResults?.[cluster]?.data ?? null,
    loading: !!isLoading || !!isFetching,
  };
}

function InstancesCount({ cluster, kind, served }: InstancesCountProps) {
  const ResourceClass = useMemo(
    () =>
      makeWorkloadClass(
        { group: kind.group, version: kind.version, kind: kind.kind },
        served.plural,
        served.namespaced
      ),
    [kind.group, kind.version, kind.kind, served.plural, served.namespaced]
  );

  // The cluster is explicit: useList spans every selected cluster otherwise.
  // An interval turns the live watch off: a count does not need every event of
  // every Pod or Deployment streamed to the browser, one watch per row.
  // No namespace is passed on purpose: the count is cluster-wide, so it does not
  // follow the namespace selector the Workloads table narrows by. Clusters with
  // allowed namespaces never get here for a namespaced kind.
  const list = ResourceClass.useList({ cluster, refetchInterval: COUNT_REFRESH_MS });
  const [items, error] = list;

  // A 403 is shown in the cell only: it is the user's permissions, which asking
  // again cannot change. Any other failure is also told to the page, so it can
  // warn and offer Retry instead of leaving it to a tooltip.
  const report = useContext(InstancesErrorContext);
  const reporter = useId();
  const failure = error && !isForbidden(error) ? error : null;
  const latestFailure = useRef(failure);
  latestFailure.current = failure;
  const failureMessage = failure?.message;
  useEffect(() => {
    if (latestFailure.current) {
      report(cluster, kind, latestFailure.current, reporter);
    }
    return () => report(cluster, kind, null, reporter);
  }, [report, cluster, kind.group, kind.version, kind.kind, failureMessage]);

  if (error) {
    // The count is cluster-wide, so a user who may list only in some
    // namespaces gets a 403 for a kind the Workloads table still shows.
    if (isForbidden(error)) {
      return (
        <InfoTooltip
          label="No count"
          tooltip="You are not allowed to list this kind across the cluster"
        >
          -
        </InfoTooltip>
      );
    }
    return <InstancesError label="Error" tooltip={error.message} />;
  }
  // A namespaced kind is a cluster total only when the request that completed
  // for this cluster named no namespace. The selector can change while the cell
  // stays mounted, so the answer is read from the list, not from the namespaces
  // allowed when the cell mounted. No completed request means a restriction left
  // nothing to ask, or the first answer is still on its way.
  if (served.namespaced) {
    const { completed, loading } = listScope(list, cluster);
    if (!completed ? !loading : !!completed.namespace) {
      return <NamespaceLimitedCount />;
    }
  }
  if (items === null) {
    return <LoadingDots reason={`Loading the ${kind.kind} objects of this cluster`} />;
  }

  const count = items.filter(item => isRootWorkload(item.jsonData as Workload)).length;
  return <span>{count}</span>;
}
