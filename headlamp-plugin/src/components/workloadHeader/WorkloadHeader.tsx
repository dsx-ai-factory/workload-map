// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Icon } from '@iconify/react';
import { K8s } from '@kinvolk/headlamp-plugin/lib';
import {
  AuthVisible,
  DateLabel,
  Link,
  SectionBox,
  ViewButton,
} from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import type { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import Chip from '@mui/material/Chip';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { type MouseEvent, useMemo } from 'react';
import { type Definition, KartaCR } from '../../lib/karta/definitions';
import { isShownOnMapByDefault } from '../../lib/karta/mapKinds';
import { statusItems } from '../../lib/karta/phases';
import { StatusCell } from '../dataTable/cells/StatusCell';
import { RouteLink } from '../routeLink/RouteLink';

// What the header reads of the live object: the object itself supplies what the
// YAML view shows.
export interface HeaderWorkload {
  metadata: { name: string; namespace?: string; uid?: string; creationTimestamp: string };
  jsonData: { apiVersion?: string };
}

export interface WorkloadHeaderProps {
  workload: HeaderWorkload;
  // From the workload reference: the object does not keep its cluster once a
  // watch event rebuilds it, and the view is about one cluster only.
  cluster: string;
  definition: Definition;
  // The plural that discovery reported, which names the workload's CRD.
  plural: string;
  phases: string[];
  statusError?: string;
  // Set where the view is a drawer: closes it. A link that leaves for another
  // page would otherwise leave the drawer open over that page.
  onClose?: () => void;
}

interface NativeResourceLinkProps {
  cluster: string;
  crd: string;
  namespace: string;
  name: string;
  // The workload as a resource instance, for the permission check.
  item: KubeObject;
}

// Its own component because a hook cannot be conditional, and a core kind
// (empty group) has no CRD to ask about. The link is shown only for a CRD that
// was found: Headlamp's page fails outright for a name it cannot resolve. That
// page reads the one object with a get, while this view lists, so a user who may
// list but not get would land on a Forbidden page: the link also needs get.
function NativeResourceLink({ cluster, crd, namespace, name, item }: NativeResourceLinkProps) {
  const [nativeCRD] = K8s.ResourceClasses.CustomResourceDefinition.useGet(crd, undefined, {
    cluster,
  });
  if (!nativeCRD) {
    return null;
  }
  return (
    <AuthVisible item={item} authVerb="get">
      <RouteLink
        routeName="customresource"
        params={{ crd, namespace: namespace || '-', crName: name }}
        cluster={cluster}
      >
        Native resource
      </RouteLink>
    </AuthVisible>
  );
}

// Linked only once both the Karta CR and its CRD have been read: Headlamp's
// custom resource page reads the CRD first, which is a separate permission, so
// a user who may read the CR alone would land on its error page.
function ClusterDefinitionName({ cluster, name }: { cluster: string; name: string }) {
  const [karta] = KartaCR.useGet(name, undefined, { cluster });
  const [kartaCRD] = K8s.ResourceClasses.CustomResourceDefinition.useGet('kartas.run.ai', undefined, {
    cluster,
  });
  if (!karta || !kartaCRD) {
    return <>{name}</>;
  }
  return (
    <RouteLink
      routeName="customresource"
      params={{ crd: 'kartas.run.ai', namespace: '-', crName: name }}
      cluster={cluster}
    >
      {name}
    </RouteLink>
  );
}

// Name and namespace live in the title line only: the meta line carries what
// the title does not, so nothing is shown twice.
export function WorkloadHeader({
  workload,
  cluster,
  definition,
  plural,
  phases,
  statusError,
  onClose,
}: WorkloadHeaderProps) {
  const { group, kind } = definition.rootKind;
  const { name, uid } = workload.metadata;
  const namespace = workload.metadata.namespace ?? '';

  // The YAML view takes the object and reads its cluster. A watch event rebuilds
  // the object without one, so a copy carries the cluster of the reference. The
  // copy keeps the object's prototype: it is still the resource instance, with
  // its methods, and not a plain object standing in for one.
  const yamlItem = useMemo(() => {
    const copy = Object.assign(Object.create(Object.getPrototypeOf(workload)), workload);
    copy.cluster = cluster;
    return copy as KubeObject;
  }, [workload, cluster]);

  // A plain click on a link of the meta line leaves the page behind the drawer,
  // so the drawer closes. A click that opens a new tab leaves it alone.
  const closeOnNavigate = onClose
    ? (event: MouseEvent<HTMLElement>) => {
        const plain =
          event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
        if (plain && (event.target as HTMLElement).closest('a')) {
          onClose();
        }
      }
    : undefined;

  return (
    // On the page, back is the browser's history, so the table keeps its filters.
    // The drawer has the table behind it and closes instead.
    <SectionBox backLink={!onClose}>
      <Stack spacing={1}>
        <Stack direction="row" spacing={1.5} alignItems="center" flexWrap="wrap">
          <Icon aria-hidden icon="mdi:cube-outline" width="1.75rem" height="1.75rem" />
          <Typography variant="h1" component="h1" sx={{ fontSize: '1.5rem', fontWeight: 600 }}>
            {name}
          </Typography>
          {namespace && <Chip size="small" variant="outlined" label={namespace} />}
          <StatusCell items={statusItems(phases, statusError)} />
          <Typography variant="body2" color="text.secondary" component="span">
            <DateLabel date={workload.metadata.creationTimestamp} format="mini" />
          </Typography>
        </Stack>

        <Stack
          direction="row"
          spacing={2}
          alignItems="center"
          flexWrap="wrap"
          role="group"
          aria-label="Workload details"
          onClick={closeOnNavigate}
        >
          <Typography variant="body2" component="span">
            {kind} ({workload.jsonData.apiVersion})
          </Typography>
          <Typography variant="body2" component="span">
            Definition:{' '}
            {definition.origin === 'cluster' ? (
              <ClusterDefinitionName cluster={cluster} name={definition.karta.metadata.name} />
            ) : (
              definition.karta.metadata.name
            )}{' '}
            ({definition.origin === 'cluster' ? 'cluster' : 'embedded catalog'})
          </Typography>
          {group && (
            <NativeResourceLink
              cluster={cluster}
              crd={`${plural}.${group}`}
              namespace={namespace}
              name={name}
              item={yamlItem}
            />
          )}
          <ViewButton item={yamlItem} />
          {/* The map opens with only some sources on and a link cannot change that, so a kind it would not show has no link. The namespace narrows its lists to the one the user may read, as an all-namespaces list can be denied. */}
          {uid && isShownOnMapByDefault(group, kind) && (
            <Link routeName="map" search={namespace ? { node: uid, namespace } : { node: uid }} activeCluster={cluster}>
              Show in Map
            </Link>
          )}
        </Stack>
      </Stack>
    </SectionBox>
  );
}
