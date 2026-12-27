// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { EngineLoadError } from './EngineLoadError';

describe('EngineLoadError', () => {
  it('names the engine and surfaces the underlying error', () => {
    render(<EngineLoadError error={new Error('wasm load failed')} onRetry={vi.fn()} />);

    expect(screen.getByText('The Karta engine failed to load')).toBeDefined();
    expect(screen.getByText('wasm load failed')).toBeDefined();
  });

  // The per-kind failures are warnings, so the error severity is what sets
  // this apart. The icon is how that severity reaches the page.
  it('is an error alert, distinct from the per-kind warnings', () => {
    render(<EngineLoadError error={new Error('x')} onRetry={vi.fn()} />);

    expect(screen.getByRole('alert')).toBeDefined();
    expect(screen.getByTestId('ErrorOutlineIcon')).toBeDefined();
  });

  it('exposes the title as a heading', () => {
    render(<EngineLoadError error={new Error('x')} onRetry={vi.fn()} />);

    expect(
      screen.getByRole('heading', { name: 'The Karta engine failed to load', level: 2 })
    ).toBeDefined();
  });

  it('offers a retry', () => {
    const onRetry = vi.fn();
    render(<EngineLoadError error={new Error('x')} onRetry={onRetry} />);

    fireEvent.click(screen.getByRole('button', { name: /retry/i }));

    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
