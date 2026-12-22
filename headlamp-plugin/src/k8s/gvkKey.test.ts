// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import { gvkKey, parseGvkKey } from './gvkKey';

describe('parseGvkKey', () => {
  it('reads back what gvkKey wrote', () => {
    const kind = { group: 'ray.io', version: 'v1', kind: 'RayJob' };

    expect(parseGvkKey(gvkKey(kind))).toEqual(kind);
  });

  it('reads the core group as empty', () => {
    expect(parseGvkKey(gvkKey({ group: '', version: 'v1', kind: 'Pod' }))).toEqual({
      group: '',
      version: 'v1',
      kind: 'Pod',
    });
  });

  it('gives undefined for a string that is not a key', () => {
    expect(parseGvkKey('rayjob')).toBeUndefined();
    expect(parseGvkKey('a/b/c, Kind=X')).toBeUndefined();
  });
});
