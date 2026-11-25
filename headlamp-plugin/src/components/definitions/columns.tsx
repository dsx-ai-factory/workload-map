// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { DateLabel, type TableColumn } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import { useContext } from 'react';
import { kindDiscovery } from '../../hooks/useServedKinds/useServedKinds';
import type { GroupVersionKind } from '../../lib/karta/karta.types';
import { readySortRank, readyStatusItem } from '../../lib/karta/readyCondition';
import { InfoNote, LoadingDots } from '../dataTable/cells/InfoTooltip';
import { InstancesCell } from '../dataTable/cells/InstancesCell';
import { StatusCell } from '../dataTable/cells/StatusCell';
import { clusterColumn, matchesAnySelected } from '../dataTable/columns';
import { SelectFilter } from '../dataTable/SelectFilter';
import type { DefinitionRow } from './definitionRow';
import { DiscoveryContext } from './DiscoveryContext';

export interface DefinitionColumnsContext {
  // Every definition is a catalog one when the CRD is missing, so the Origin
  // column would repeat the same value on each row, and the Ready column would
  // say N/A on every one.
  showOrigin: boolean;
  showCluster: boolean;
}

function DiscoveredInstances({ cluster, kind }: { cluster: string; kind: GroupVersionKind }) {
  const discoveryByCluster = useContext(DiscoveryContext);
  return (
    <InstancesCell
      cluster={cluster}
      kind={kind}
      discovery={kindDiscovery(discoveryByCluster[cluster], kind)}
    />
  );
}

export function buildDefinitionColumns(
  context: DefinitionColumnsContext
): TableColumn<DefinitionRow>[] {
  const columns: TableColumn<DefinitionRow>[] = [
    {
      id: 'name',
      header: 'Name',
      accessorFn: row => row.name,
      gridTemplate: 'auto',
    },
    {
      id: 'kind',
      header: 'Workload Kind',
      accessorFn: row => row.kind?.kind ?? '',
      gridTemplate: 'auto',
    },
    {
      id: 'components',
      header: 'Components',
      accessorFn: row => row.components.join(', '),
      enableColumnFilter: false,
      gridTemplate: 'auto',
    },
    {
      id: 'instances',
      header: 'Instances',
      // Nothing to sort or filter on, but the table re-renders a cell only when
      // this value changes, so it must change with everything the cell shows.
      accessorFn: row =>
        [
          row.cluster,
          row.kind?.group,
          row.kind?.version,
          row.kind?.kind,
          row.status,
          row.inactiveReason,
        ].join('/'),
      enableSorting: false,
      enableColumnFilter: false,
      Cell: ({ row }) => {
        const { kind, cluster, status, inactiveReason } = row.original;
        if (!kind) {
          return <span>-</span>;
        }
        if (status === 'pending') {
          return <LoadingDots reason="Waiting for the definitions installed in the cluster" />;
        }
        // The count is per workload kind, so an overridden definition would
        // list the same kind as the one that replaces it.
        if (status === 'inactive' && inactiveReason === 'overridden') {
          return (
            <InfoNote
              label="Not counted"
              tooltip="Counted on the definition that overrides this one"
            />
          );
        }
        return <DiscoveredInstances cluster={cluster} kind={kind} />;
      },
      gridTemplate: 'min-content',
    },
    {
      id: 'ready',
      header: 'Ready',
      // The label the cell shows, so the filter lists what the user sees. Sorted
      // by severity, because the labels would otherwise sort alphabetically.
      accessorFn: row => readyStatusItem(row.ready).label,
      sortingFn: (a, b) => readySortRank(a.original.ready) - readySortRank(b.original.ready),
      // Exact, not by substring: "Ready" is part of "Not Ready".
      filterVariant: 'multi-select',
      Filter: SelectFilter,
      filterFn: matchesAnySelected,
      Cell: ({ row }) => <StatusCell items={[readyStatusItem(row.original.ready)]} />,
      gridTemplate: 'min-content',
    },
    {
      id: 'age',
      header: 'Age',
      accessorFn: row => (row.creationTimestamp ? -new Date(row.creationTimestamp).getTime() : 0),
      enableColumnFilter: false,
      Cell: ({ row }) =>
        row.original.creationTimestamp ? (
          <DateLabel date={row.original.creationTimestamp} format="mini" />
        ) : (
          <span>-</span>
        ),
      gridTemplate: 'min-content',
    },
  ];

  if (context.showCluster) {
    columns.splice(1, 0, clusterColumn<DefinitionRow>());
  }
  if (context.showOrigin) {
    columns.splice(context.showCluster ? 2 : 1, 0, {
      id: 'origin',
      header: 'Origin',
      accessorFn: row => row.origin,
      gridTemplate: 'min-content',
    });
  }
  return columns.filter(column => context.showOrigin || column.id !== 'ready');
}
