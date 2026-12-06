// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { useContext } from 'react';
import { KARTA_CRD_NAME, KartaCR } from '../../lib/karta/definitions';
import { RouteLink } from '../routeLink/RouteLink';
import { KartaCRDContext } from './KartaCRDContext';

interface DefinitionNameProps {
  cluster: string;
  name: string;
}

// Headlamp's custom resource page reads the CRD first, which is a separate
// permission from reading the CR, so a user who may read the CR alone would land
// on its error page. The name stays text until both have been read.
function DefinitionName({ cluster, name, linked }: DefinitionNameProps & { linked: boolean }) {
  if (!linked) {
    return <>{name}</>;
  }
  return (
    <RouteLink
      routeName="customresource"
      params={{ crd: KARTA_CRD_NAME, namespace: '-', crName: name }}
      cluster={cluster}
    >
      {name}
    </RouteLink>
  );
}

// For a table row, which was listed from the cluster's Karta CRs and so already
// proves the CR was read. The CRD answer comes from the table, once per cluster.
export function DefinitionNameLink({ cluster, name }: DefinitionNameProps) {
  const readableCRDs = useContext(KartaCRDContext);
  return <DefinitionName cluster={cluster} name={name} linked={readableCRDs.has(cluster)} />;
}

// For a name that was not listed with its CR, such as the header of a workload.
export function ClusterDefinitionName({ cluster, name }: DefinitionNameProps) {
  const [karta] = KartaCR.useGet(name, undefined, { cluster });
  const [kartaCRD] = K8s.ResourceClasses.CustomResourceDefinition.useGet(
    KARTA_CRD_NAME,
    undefined,
    { cluster }
  );
  return <DefinitionName cluster={cluster} name={name} linked={!!karta && !!kartaCRD} />;
}
