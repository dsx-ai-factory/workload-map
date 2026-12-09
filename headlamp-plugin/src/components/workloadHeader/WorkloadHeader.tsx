// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Icon } from '@iconify/react';
import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { DateLabel, Link, SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import type { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import Skeleton from '@mui/material/Skeleton';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { type MouseEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { type CheckState, reviewState } from '../../lib/karta/accessReview';
import type { Definition } from '../../lib/karta/definitions';
import { isShownOnMapByDefault } from '../../lib/karta/mapKinds';
import { statusItems } from '../../lib/karta/phases';
import { StatusCell } from '../dataTable/cells/StatusCell';
import { ClusterDefinitionName } from '../definitionName/DefinitionNameLink';
import { isPlainClick } from '../routeLink/isPlainClick';
import { RouteLink } from '../routeLink/RouteLink';
import { YamlLink } from './YamlLink';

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
  // Undefined while the status is still being evaluated.
  phases?: string[];
  statusError?: string;
  // Set where the view is a drawer: closes it. A link that leaves for another
  // page would otherwise leave the drawer open over that page.
  onClose?: () => void;
  // Shown between the title line and the meta line, such as the vitals tiles.
  children?: ReactNode;
}

interface NativeResourceLinkProps {
  cluster: string;
  crd: string;
  namespace: string;
  name: string;
  // The workload as a resource instance, for the permission check.
  item: KubeObject;
}

// Whether the user may get the workload, which Headlamp's own page needs: it
// reads the one object with a get, while this view lists. Headlamp's AuthVisible
// is not used because its cache key has no cluster, so one cluster's answer
// would be reused for the same workload on another. The result is kept with the
// workload it was asked for and ignored for any other. Not allowed until proven.
// A denial is an answer and is kept. A check that failed is not an answer: it is
// asked again once a refresh brings a new workload object, which is a sign the
// cluster is reachable, and not on a timer of its own.

function useCanGet(
  item: KubeObject,
  cluster: string,
  namespace: string,
  name: string,
  enabled: boolean
) {
  const key = `${cluster}/${namespace}/${name}`;
  const [result, setResult] = useState<{
    key: string;
    state: CheckState;
    asked: KubeObject;
  } | null>(null);
  // The item is rebuilt on every refresh, and a settled answer must not be asked again for that.
  const itemRef = useRef(item);
  itemRef.current = item;
  const resultRef = useRef(result);
  resultRef.current = result;
  // What a response is checked against when it arrives, so one for a workload
  // the user has left, or a link no longer applicable, is dropped.
  const latest = useRef({ key, enabled, mounted: true });
  latest.current.key = key;
  latest.current.enabled = enabled;
  // The workload with a request in flight. A refresh brings a new object for the
  // same workload and must leave that request alone: restarting it on every
  // refresh would discard any answer slower than the refresh interval.
  const pending = useRef<string | null>(null);
  useEffect(() => {
    latest.current.mounted = true;
    return () => {
      latest.current.mounted = false;
    };
  }, []);
  // Set only for an object newer than the one the failed check was asked with.
  const retryOn =
    result?.key === key && result.state === 'failed' && result.asked !== item ? item : null;

  useEffect(() => {
    // The effect also runs when retryOn goes back to null, with an answer in hand.
    const settled = resultRef.current?.key === key && resultRef.current.state !== 'failed';
    // A failed check is asked again for a newer object only: asking for the same
    // one would send a second request per refresh.
    const failed = resultRef.current;
    const failedForThisObject =
      failed?.key === key && failed.state === 'failed' && failed.asked === itemRef.current;
    if (!enabled || settled || failedForThisObject || pending.current === key) {
      return;
    }
    pending.current = key;
    Promise.resolve()
      .then(() => itemRef.current.getAuthorization('get'))
      .then(reviewState)
      .catch((): CheckState => 'failed')
      .then(state => {
        if (pending.current === key) {
          pending.current = null;
        }
        const now = latest.current;
        if (now.mounted && now.enabled && now.key === key) {
          // Asked of the object current when it answered, so a refresh that came
          // in meanwhile does not trigger a retry at once: a later one does.
          setResult({ key, state, asked: itemRef.current });
        }
      });
  }, [key, enabled, retryOn]);

  return enabled && result?.key === key && result.state === 'allowed';
}

// Its own component because a hook cannot be conditional, and a core kind
// (empty group) has no CRD to ask about. The link is shown only for a CRD that
// was found, because Headlamp's page fails outright for a name it cannot
// resolve, and only for a workload the user may get.
function NativeResourceLink({ cluster, crd, namespace, name, item }: NativeResourceLinkProps) {
  const [nativeCRD] = K8s.ResourceClasses.CustomResourceDefinition.useGet(crd, undefined, {
    cluster,
  });
  const canGet = useCanGet(item, cluster, namespace, name, !!nativeCRD);
  if (!nativeCRD || !canGet) {
    return null;
  }
  return (
    <RouteLink
      routeName="customresource"
      params={{ crd, namespace: namespace || '-', crName: name }}
      cluster={cluster}
    >
      Native resource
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
  children,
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
        if (isPlainClick(event) && (event.target as HTMLElement).closest('a')) {
          onClose();
        }
      }
    : undefined;

  return (
    // On the page, back is the browser's history, so the table keeps its filters.
    // The drawer has the table behind it and closes instead.
    <SectionBox backLink={!onClose}>
      <Stack spacing={2}>
        <Stack direction="row" spacing={1.5} useFlexGap alignItems="center" flexWrap="wrap">
          <Icon aria-hidden icon="mdi:cube-outline" width="1.75rem" height="1.75rem" />
          <Typography variant="h1" component="h1" sx={{ fontSize: '1.5rem', fontWeight: 600 }}>
            {name}
          </Typography>
          {namespace && <Chip size="small" variant="outlined" label={namespace} />}
          <Box role="status">
            {phases === undefined && statusError === undefined ? (
              <>
                <Skeleton variant="rounded" width={72} height={24} data-testid="status-loading" />
                <Box
                  component="span"
                  sx={{
                    position: 'absolute',
                    width: 1,
                    height: 1,
                    overflow: 'hidden',
                    clip: 'rect(0 0 0 0)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  Loading status
                </Box>
              </>
            ) : (
              <StatusCell items={statusItems(phases ?? [], statusError)} />
            )}
          </Box>
          <Typography variant="body2" color="text.secondary" component="span">
            <DateLabel date={workload.metadata.creationTimestamp} format="mini" />
          </Typography>
        </Stack>

        {children}

        <Stack
          direction="row"
          spacing={2}
          useFlexGap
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
          <YamlLink item={yamlItem} />
          {/* The map opens with only some sources on and a link cannot change that, so a kind it would not show has no link. The namespace narrows its lists to the one the user may read, as an all-namespaces list can be denied. */}
          {uid && isShownOnMapByDefault(group, kind) && (
            <Link
              routeName="map"
              search={namespace ? { node: uid, namespace } : { node: uid }}
              activeCluster={cluster}
            >
              Show in Map
            </Link>
          )}
        </Stack>
      </Stack>
    </SectionBox>
  );
}
