// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { basename, resolve } from 'node:path';
import { repoRoot } from '../utils/paths.js';
import { readObjects, yamlFiles } from './manifests.js';

export interface CatalogDefinition {
  name: string;
  group: string;
  version: string;
  kind: string;
  experimental: boolean;
  file: string;
}

interface KartaSpec {
  experimental?: boolean;
  structureDefinition: {
    rootComponent: { kind: { group: string; version: string; kind: string } };
  };
}

export const catalogDir = resolve(repoRoot, 'docs', 'catalog');

// The embedded catalog, as the plugin lists it: an experimental definition is
// left out unless the setting is on.
export function catalogDefinitions(includeExperimental = false): CatalogDefinition[] {
  return yamlFiles(catalogDir)
    .flatMap(path =>
      readObjects(path)
        .filter(object => object.kind === 'Karta')
        .map(object => ({ object, file: basename(path) }))
    )
    .map(({ object, file }) => {
      const spec = object.spec as KartaSpec;
      const { group, version, kind } = spec.structureDefinition.rootComponent.kind;
      return {
        name: object.metadata.name,
        group,
        version,
        kind,
        experimental: spec.experimental === true,
        file,
      };
    })
    .filter(definition => includeExperimental || !definition.experimental);
}
