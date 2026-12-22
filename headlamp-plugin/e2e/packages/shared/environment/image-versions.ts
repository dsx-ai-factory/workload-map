// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { imageVersionsPath } from '../utils/paths.js';
import { DIGEST, IMAGE, record, text, VERSION } from '../utils/validate.js';

export interface ImageVersion {
  image: string;
  version: string;
  digest: string;
}

export interface ImageVersions {
  headlamp: ImageVersion;
  stub: ImageVersion;
}

function imageVersion(raw: unknown, path: string): ImageVersion {
  const value = record('image-versions.yaml', raw, path);
  return {
    image: text('image-versions.yaml', value.image, `${path}.image`, IMAGE),
    version: text('image-versions.yaml', value.version, `${path}.version`, VERSION),
    digest: text('image-versions.yaml', value.digest, `${path}.digest`, DIGEST),
  };
}

export function loadImageVersions(file = imageVersionsPath): ImageVersions {
  const raw = record('image-versions.yaml', parse(readFileSync(file, 'utf8')), 'the file');
  return { headlamp: imageVersion(raw.headlamp, 'headlamp'), stub: imageVersion(raw.stub, 'stub') };
}

export function imageReference({ image, version, digest }: ImageVersion): string {
  return `${image}:${version}@${digest}`;
}
