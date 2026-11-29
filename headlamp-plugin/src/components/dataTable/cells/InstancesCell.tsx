// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Icon } from '@iconify/react';
import { useTheme } from '@mui/material/styles';
import { useMemo } from 'react';
import type { KindDiscovery, ServedKind } from '../../../hooks/useServedKinds/useServedKinds';
import type { GroupVersionKind, Workload } from '../../../lib/karta/karta.types';
import { isRootWorkload, makeWorkloadClass } from '../../../lib/karta/workloads';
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
      return <InstancesCount cluster={cluster} kind={kind} served={discovery.served} />;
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
  // follow the namespace selector the Workloads table narrows by.
  const [items, error] = ResourceClass.useList({ cluster, refetchInterval: COUNT_REFRESH_MS });

  if (error) {
    // The count is cluster-wide, so a user who may list only in some
    // namespaces gets a 403 for a kind the Workloads table still shows.
    if (error.status === 403) {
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
  if (items === null) {
    return <LoadingDots reason={`Loading the ${kind.kind} objects of this cluster`} />;
  }

  const count = items.filter(item => isRootWorkload(item.jsonData as Workload)).length;
  return <span>{count}</span>;
}
