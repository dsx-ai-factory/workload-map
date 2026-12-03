// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Router } from '@kinvolk/headlamp-plugin/lib';
import MuiLink from '@mui/material/Link';
import type { MouseEvent, ReactNode } from 'react';
import { Link as RouterLink } from 'react-router-dom';

export interface RouteLinkProps {
  routeName: string;
  params: Record<string, string>;
  // The cluster segment of the address, written by the caller: Headlamp's own
  // Link builds it from every selected cluster ("east+west"), and the page a
  // link opens can read its CRD from a cluster of that name.
  cluster: string;
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
  children: ReactNode;
}

// A real anchor to a named route, so the browser keeps its link actions.
export function RouteLink({ routeName, params, cluster, onClick, children }: RouteLinkProps) {
  return (
    <MuiLink
      component={RouterLink}
      to={Router.createRouteURL(routeName, { ...params, cluster })}
      onClick={onClick}
    >
      {children}
    </MuiLink>
  );
}
