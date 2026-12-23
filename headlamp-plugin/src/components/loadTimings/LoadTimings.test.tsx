// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LoadTimings } from './LoadTimings';

const stages = [
  { key: 'engine', label: 'Engine' },
  { key: 'workload', label: 'Workload' },
  { key: 'tree', label: 'Structure' },
];

describe('LoadTimings', () => {
  it('lists every stage, with the time of the ones that are ready', () => {
    render(<LoadTimings stages={stages} times={{ engine: 1820 }} />);

    expect(screen.getByTestId('load-stage-engine').textContent).toBe('Engine: 1.82 s');
    expect(screen.getByTestId('load-stage-engine').getAttribute('data-ready')).toBe('true');
    expect(screen.getByTestId('load-stage-workload').textContent).toBe('Workload: waiting');
    expect(screen.getByTestId('load-stage-tree').getAttribute('data-ready')).toBe('false');
  });

  it('sums the page up in a line once it has loaded, with the gap behind each stage', () => {
    render(
      <LoadTimings compact stages={stages} times={{ engine: 1820, workload: 2100, tree: 2600 }} />
    );

    expect(screen.getByTestId('load-timings').textContent).toBe(
      'Loaded in 2.60 s. Engine 1.82 s (+1.82 s) · Workload 2.10 s (+0.28 s) · Structure 2.60 s (+0.50 s)'
    );
  });

  it('leaves out a stage that is not ready, and counts from the last one that is', () => {
    render(<LoadTimings compact stages={stages} times={{ engine: 500 }} />);

    expect(screen.getByTestId('load-timings').textContent).toBe(
      'Loaded in 0.50 s. Engine 0.50 s (+0.50 s)'
    );
  });

  it('never shows a gap below zero when a stage was ready before the one listed ahead of it', () => {
    render(<LoadTimings compact stages={stages} times={{ engine: 900, workload: 400 }} />);

    expect(screen.getByTestId('load-timings').textContent).toContain('Workload 0.40 s (+0.00 s)');
  });
});
