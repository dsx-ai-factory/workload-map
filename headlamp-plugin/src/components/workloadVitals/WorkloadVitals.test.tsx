// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  SectionBox: ({ children }: any) => <div>{children}</div>,
}));

import { WorkloadVitals } from './WorkloadVitals';

const created = '2026-01-01T00:55:00Z';
const now = Date.parse('2026-01-01T02:00:00Z');

afterEach(() => {
  vi.useRealTimers();
});

describe('WorkloadVitals', () => {
  it('shows the runtime and where it comes from', () => {
    render(<WorkloadVitals creationTimestamp={created} phases={['Running']} now={now} />);
    expect(screen.getByText('Runtime')).toBeTruthy();
    expect(screen.getByText('1h 5m')).toBeTruthy();
    expect(screen.getByText('since metadata.creationTimestamp')).toBeTruthy();
  });

  it('does not count a workload that is suspended or has not started', () => {
    const { unmount } = render(
      <WorkloadVitals creationTimestamp={created} phases={['Suspended']} now={now} />
    );
    expect(screen.getByText('n/a')).toBeTruthy();
    expect(screen.getByText('suspended, not running')).toBeTruthy();
    unmount();

    render(<WorkloadVitals creationTimestamp={created} phases={['Initializing']} now={now} />);
    expect(screen.getByText('not running yet')).toBeTruthy();
  });

  it('shows n/a for the runtime of a workload that has ended', () => {
    render(<WorkloadVitals creationTimestamp={created} phases={['Failed']} now={now} />);
    expect(screen.getByText('n/a')).toBeTruthy();
  });

  it('shows no figure while the status is still being evaluated', () => {
    render(<WorkloadVitals creationTimestamp={created} phases={[]} statusPending now={now} />);
    expect(screen.queryByText('1h 5m')).toBeNull();
    expect(screen.queryByText('n/a')).toBeNull();
  });

  it('shows n/a when the status could not be evaluated, not a running time', () => {
    render(
      <WorkloadVitals creationTimestamp={created} phases={[]} statusError="wasm down" now={now} />
    );
    expect(screen.getByText('n/a')).toBeTruthy();
    expect(screen.queryByText('1h 5m')).toBeNull();
  });

  it('says why there is no runtime for an ended workload and for a failed status', () => {
    const { unmount } = render(
      <WorkloadVitals creationTimestamp={created} phases={['Completed']} now={now} />
    );
    expect(screen.getByText('ended, no end time is kept')).toBeTruthy();
    unmount();

    render(<WorkloadVitals creationTimestamp={created} phases={[]} statusError="x" now={now} />);
    expect(screen.getByText('status unavailable')).toBeTruthy();
  });

  it('shows n/a for a creation time ahead of the clock, not 0s', () => {
    render(
      <WorkloadVitals creationTimestamp="2026-01-01T03:00:00Z" phases={['Running']} now={now} />
    );
    expect(screen.getByText('n/a')).toBeTruthy();
    expect(screen.getByText('creation time is ahead of this clock')).toBeTruthy();
    expect(screen.queryByText('0s')).toBeNull();
  });

  it('marks the tile busy while the status is pending, and not after', () => {
    const { rerender } = render(
      <WorkloadVitals creationTimestamp={created} phases={[]} statusPending now={now} />
    );
    expect(screen.getByRole('group', { name: 'Runtime' }).getAttribute('aria-busy')).toBe('true');

    rerender(<WorkloadVitals creationTimestamp={created} phases={['Running']} now={now} />);
    expect(screen.getByRole('group', { name: 'Runtime' }).getAttribute('aria-busy')).toBe('false');
  });

  it('shows n/a without a creation time', () => {
    render(<WorkloadVitals phases={['Running']} now={now} />);
    expect(screen.getByText('n/a')).toBeTruthy();
    expect(screen.getByText('no creation time')).toBeTruthy();
  });

  it('follows the clock between reads of the workload', () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    render(<WorkloadVitals creationTimestamp={created} phases={['Running']} />);
    expect(screen.getByText('1h 5m')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText('1h 6m')).toBeTruthy();
  });

  describe('the clock', () => {
    it('stops its timer when the tile is removed', () => {
      vi.useFakeTimers();
      const clear = vi.spyOn(globalThis, 'clearInterval');
      const { unmount } = render(
        <WorkloadVitals creationTimestamp={created} phases={['Running']} />
      );
      unmount();
      expect(clear).toHaveBeenCalled();
    });

    it.each([
      ['a fixed clock', { phases: ['Running'], now }],
      ['a pending status', { phases: [], statusPending: true }],
      ['a failed status', { phases: [], statusError: 'x' }],
      ['an ended workload', { phases: ['Failed'] }],
      ['a suspended workload', { phases: ['Suspended'] }],
      ['a degraded and suspending workload', { phases: ['Degraded', 'Suspending'] }],
      ['a workload that has not started', { phases: ['Initializing'] }],
    ])('does not start a timer for %s', (_name, props) => {
      vi.useFakeTimers();
      const start = vi.spyOn(globalThis, 'setInterval');
      render(<WorkloadVitals creationTimestamp={created} {...props} />);
      expect(start).not.toHaveBeenCalled();
    });
  });
});
