// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Static, re-exported, dynamic and required imports of a components folder.
const componentsImport = /(from\s+|import\s*\(\s*|require\s*\(\s*)['"](\.\.\/)+components\//;

// lib is used by code that is not UI as well, so it must not reach up into
// components: the dependency would run the wrong way and could become a cycle.
describe('lib/karta', () => {
  it('does not import from components, in any subfolder', () => {
    const sources = readdirSync(__dirname, { recursive: true, encoding: 'utf8' }).filter(
      name => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)
    );
    expect(sources.length).toBeGreaterThan(0);

    const offenders = sources.filter(name =>
      componentsImport.test(readFileSync(`${__dirname}/${name}`, 'utf8'))
    );
    expect(offenders).toEqual([]);
  });

  it('recognizes every way of importing from components', () => {
    expect(componentsImport.test(`import { a } from '../components/a';`)).toBe(true);
    expect(componentsImport.test(`export { a } from '../../components/a';`)).toBe(true);
    expect(componentsImport.test(`const a = await import('../../components/a');`)).toBe(true);
    expect(componentsImport.test(`const a = require("../components/a");`)).toBe(true);
    expect(componentsImport.test(`import { a } from './phases';`)).toBe(false);
  });
});
