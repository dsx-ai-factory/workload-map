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
import { TextFilter } from '../dataTable/TextFilter';
import { DefinitionNameLink } from '../definitionName/DefinitionNameLink';
import type { DefinitionRow } from './definitionRow';
import { DefinitionRowsContext } from './DefinitionRowsContext';
import { DiscoveryContext } from './DiscoveryContext';

export interface DefinitionColumnsContext {
  // Whether any selected cluster has the Karta CRD. Without it every definition
  // is a catalog one, so the Origin column would repeat the same value on each
  // row, and the Ready column would say N/A on every one: both are left out.
  hasKartaCRD: boolean;
  showCluster: boolean;
}

function DiscoveredInstances({ cluster, kind }: { cluster: string; kind: GroupVersionKind }) {
  const discoveryByCluster = useContext(DiscoveryContext);
  return (
    <InstancesCell
      cluster={cluster}
      kind={kind}
      discovery={kindDiscovery(discoveryByCluster.get(cluster), kind)}
    />
  );
}

// The label is what the column is keyed, sorted and filtered by, so a tooltip
// that changes under the same label has to come from the current row instead.
function ReadyCell({ row }: { row: DefinitionRow }) {
  const rowsById = useContext(DefinitionRowsContext);
  return <StatusCell items={[readyStatusItem((rowsById.get(row.id) ?? row).ready)]} />;
}

export function buildDefinitionColumns(
  context: DefinitionColumnsContext
): TableColumn<DefinitionRow>[] {
  const readyColumn: TableColumn<DefinitionRow> = {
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
    Cell: ({ row }) => <ReadyCell row={row.original} />,
    gridTemplate: 'min-content',
  };

  const originColumn: TableColumn<DefinitionRow> = {
    id: 'origin',
    header: 'Origin',
    accessorFn: row => row.origin,
    Filter: TextFilter,
    gridTemplate: 'min-content',
  };

  return [
    {
      id: 'name',
      header: 'Name',
      accessorFn: row => row.name,
      Filter: TextFilter,
      // Catalog definitions are not CRs on the cluster, so there is no page to open.
      Cell: ({ row }) =>
        row.original.origin === 'cluster' ? (
          <DefinitionNameLink cluster={row.original.cluster} name={row.original.name} />
        ) : (
          row.original.name
        ),
      gridTemplate: 'auto',
    },
    ...(context.showCluster ? [clusterColumn<DefinitionRow>()] : []),
    ...(context.hasKartaCRD ? [originColumn] : []),
    {
      id: 'kind',
      header: 'Workload Kind',
      accessorFn: row => row.kind?.kind ?? '',
      Filter: TextFilter,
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
      // Nothing to sort or filter on: the key only makes the table re-render the
      // cell when something it shows changes.
      accessorFn: row => row.instancesKey,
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
    ...(context.hasKartaCRD ? [readyColumn] : []),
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
}
