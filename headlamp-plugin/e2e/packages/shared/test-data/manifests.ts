// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseAllDocuments } from 'yaml';
import { manifestsDir } from '../utils/paths.js';

export interface ManifestObject {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace?: string; [field: string]: unknown };
  spec?: unknown;
  status?: unknown;
  [field: string]: unknown;
}

export function readObjects(file: string): ManifestObject[] {
  // A YAML error is recorded on the document, not thrown, and toJS() returns
  // whatever could be recovered.
  return parseAllDocuments(readFileSync(file, 'utf8'))
    .map(doc => {
      if (doc.errors.length > 0) {
        throw new Error(`${file}: ${doc.errors[0].message}`);
      }
      return doc.toJS() as ManifestObject | null;
    })
    .filter((object): object is ManifestObject => object !== null);
}

export function yamlFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter(name => name.endsWith('.yaml'))
    .sort()
    .map(name => resolve(dir, name));
}

// Every object of a manifest set, in apply order. Both flows read the same files,
// so a row means the same in both and an expected value is never typed twice.
export function manifestObjects(set: string): ManifestObject[] {
  return yamlFiles(resolve(manifestsDir, set)).flatMap(readObjects);
}

export function crdObjects(): ManifestObject[] {
  return yamlFiles(resolve(manifestsDir, 'base', 'crds')).flatMap(readObjects);
}

// A Karta document in a manifest set is the status of a catalog CR, not a
// workload: it carries a name and a status only.
export function isKartaStatus(object: ManifestObject): boolean {
  return object.kind === 'Karta';
}

// Every other manifest object except a Namespace is a workload of a catalog
// kind, and none has a controller owner, so each is one row of the Workloads
// table.
export function manifestWorkloads(set: string): ManifestObject[] {
  return manifestObjects(set).filter(
    object => object.kind !== 'Namespace' && !isKartaStatus(object)
  );
}

export interface GeneratedWorkloads {
  count: number;
  namePrefix: string;
  namespace: string;
}

// The workload of a manifest set with the given name.
export function manifestWorkload(set: string, name: string): ManifestObject {
  const object = manifestWorkloads(set).find(workload => workload.metadata.name === name);
  if (!object) {
    throw new Error(`the ${set} manifests have no workload ${name}`);
  }
  return object;
}

// Many running JobSets, for the pagination and the filters. Each is a copy of
// the train-running manifest, so each evaluates as Running.
export function generatedWorkloads({
  count,
  namePrefix,
  namespace,
}: GeneratedWorkloads): ManifestObject[] {
  const template = manifestWorkload('karta', 'train-running');
  return Array.from({ length: count }, (_, i) => ({
    ...template,
    metadata: { name: `${namePrefix}-${String(i).padStart(3, '0')}`, namespace },
  }));
}
