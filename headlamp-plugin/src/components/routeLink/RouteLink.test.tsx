// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render, screen } from '@testing-library/react';
// Headlamp's own createRouteURL is not mocked here: the other tests replace it
// with a template, so only this one checks that the route names and parameters
// used by the plugin resolve against Headlamp's route table.
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { RouteLink } from './RouteLink';

function renderLink(routeName: string, params: Record<string, string>, cluster: string) {
  return render(
    <MemoryRouter>
      <RouteLink routeName={routeName} params={params} cluster={cluster}>
        open
      </RouteLink>
    </MemoryRouter>
  );
}

describe('RouteLink', () => {
  // The details page of a custom resource, the target of the definition and
  // native resource links.
  it('resolves Headlamp\'s custom resource route for the given cluster', () => {
    renderLink('customresource', { crd: 'kartas.run.ai', namespace: '-', crName: 'x' }, 'prod');

    expect(screen.getByRole('link', { name: 'open' }).getAttribute('href')).toBe(
      '/c/prod/customresources/kartas.run.ai/-/x'
    );
  });

  // The cluster segment is the caller's: with several clusters selected the
  // link must not name them all unless asked to.
  it('writes the cluster segment it is given', () => {
    renderLink('customresource', { crd: 'a.b', namespace: 'ns', crName: 'x' }, 'east+west');

    expect(screen.getByRole('link', { name: 'open' }).getAttribute('href')).toContain(
      '/c/east+west/'
    );
  });
});
