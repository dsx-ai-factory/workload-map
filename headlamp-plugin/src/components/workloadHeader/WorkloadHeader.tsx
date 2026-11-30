// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Icon } from '@iconify/react';
import { K8s } from '@kinvolk/headlamp-plugin/lib';
import {
  DateLabel,
  Link,
  SectionBox,
  ViewButton,
} from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Chip from '@mui/material/Chip';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { type Definition, KartaCR } from '../../lib/karta/definitions';
import { statusItems } from '../../lib/karta/phases';
import { StatusCell } from '../dataTable/cells/StatusCell';

export interface WorkloadHeaderProps {
  // The live object, which carries the cluster and what the YAML view shows.
  workload: any;
  definition: Definition;
  // The plural that discovery reported, which names the workload's CRD.
  plural: string;
  phases: string[];
  statusError?: string;
}

interface NativeResourceLinkProps {
  cluster: string;
  crd: string;
  namespace: string;
  name: string;
}

// Its own component because a hook cannot be conditional, and a core kind
// (empty group) has no CRD to ask about. The link is shown only for a CRD that
// was found: Headlamp's page fails outright for a name it cannot resolve.
function NativeResourceLink({ cluster, crd, namespace, name }: NativeResourceLinkProps) {
  const [nativeCRD] = K8s.ResourceClasses.CustomResourceDefinition.useGet(crd, undefined, {
    cluster,
  });
  if (!nativeCRD) {
    return null;
  }
  return (
    <Link
      routeName="customresource"
      params={{ crd, namespace: namespace || '-', crName: name }}
      activeCluster={cluster}
    >
      Native resource
    </Link>
  );
}

// Linked only once the Karta CR has been read: a user who may read the
// workload but not kartas.run.ai would otherwise land on Headlamp's error page.
function ClusterDefinitionName({ cluster, name }: { cluster: string; name: string }) {
  const [karta] = KartaCR.useGet(name, undefined, { cluster });
  if (!karta) {
    return <>{name}</>;
  }
  return (
    <Link
      routeName="customresource"
      params={{ crd: 'kartas.run.ai', namespace: '-', crName: name }}
      activeCluster={cluster}
    >
      {name}
    </Link>
  );
}

// Name and namespace live in the title line only: the meta line carries what
// the title does not, so nothing is shown twice.
export function WorkloadHeader({
  workload,
  definition,
  plural,
  phases,
  statusError,
}: WorkloadHeaderProps) {
  const { group, kind } = definition.rootKind;
  const cluster: string = workload.cluster;
  const name: string = workload.metadata.name;
  const namespace: string = workload.metadata.namespace ?? '';
  const uid: string | undefined = workload.metadata.uid;

  return (
    <SectionBox>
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
          aria-label="Workload details"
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
            />
          )}
          <ViewButton item={workload} />
          {uid && (
            <Link routeName="map" search={{ node: uid }} activeCluster={cluster}>
              Show in Map
            </Link>
          )}
        </Stack>
      </Stack>
    </SectionBox>
  );
}
