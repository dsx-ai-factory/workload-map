// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@iconify/react', () => ({ Icon: ({ icon }: any) => <i data-icon={icon} /> }));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  StatusLabel: ({ status, children }: any) => <span data-status={status}>{children}</span>,
}));

import { StatusCell } from './StatusCell';

describe('StatusCell', () => {
  it('renders one pill per item, in the given order', () => {
    render(
      <StatusCell
        items={[
          { label: 'Degraded', status: 'warning' },
          { label: 'Running', status: 'success' },
        ]}
      />
    );
    const labels = screen.getAllByText(/Running|Degraded/).map(el => el.textContent);
    expect(labels).toEqual(['Degraded', 'Running']);
    expect(screen.getByText('Running').getAttribute('data-status')).toBe('success');
  });

  it('shows the tooltip of an item that has one, and only that one', () => {
    render(
      <StatusCell
        items={[
          { label: 'Not Ready', status: 'error', tooltip: 'CRDMissing: no CRD' },
          { label: 'Running', status: 'success' },
        ]}
      />
    );
    expect(screen.getByRole('button', { name: 'Not Ready' })).toBeTruthy();
    expect(screen.queryAllByRole('tooltip')).toHaveLength(0);
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('lets the keyboard reach an explained pill, and only that one', () => {
    render(
      <StatusCell
        items={[
          { label: 'Not Ready', status: 'error', tooltip: 'CRDMissing: no CRD' },
          { label: 'Running', status: 'success' },
        ]}
      />
    );
    const explained = screen.getByRole('button', { name: 'Not Ready' });
    expect(explained.getAttribute('tabindex')).toBe('0');
    expect(screen.getByText('Running').closest('[tabindex]')).toBeNull();
  });

  it('marks a warning and an error pill with the alert icon, and no other', () => {
    const { container } = render(
      <StatusCell
        items={[
          { label: 'Failed', status: 'error' },
          { label: 'Degraded', status: 'warning' },
          { label: 'Running', status: 'success' },
          { label: 'Completed', status: '' },
        ]}
      />
    );
    const iconIn = (label: string) =>
      screen.getByText(label).querySelector('[data-icon="mdi:alert-outline"]');

    expect(iconIn('Failed')).not.toBeNull();
    expect(iconIn('Degraded')).not.toBeNull();
    expect(iconIn('Running')).toBeNull();
    expect(iconIn('Completed')).toBeNull();
    expect(container.querySelectorAll('[data-icon]')).toHaveLength(2);
  });

  it('shows a plain item as bare text, without the pill', () => {
    render(<StatusCell items={[{ label: 'N/A', status: '', plain: true }]} />);
    const text = screen.getByText('N/A');
    expect(text.hasAttribute('data-status')).toBe(false);
    expect(text.closest('[data-status]')).toBeNull();
  });

  it('keeps the tooltip of a plain item reachable by keyboard', () => {
    render(<StatusCell items={[{ label: 'N/A', status: '', plain: true, tooltip: 'Built in' }]} />);
    const stop = screen.getByRole('button', { name: 'N/A', description: 'Built in' });
    expect(stop.getAttribute('tabindex')).toBe('0');
    expect(stop.querySelector('[data-status]')).toBeNull();
  });

  it('adds no wrapper around a pill that has no tooltip', () => {
    render(<StatusCell items={[{ label: 'Running', status: 'success' }]} />);
    const pill = screen.getByText('Running');
    expect(pill.parentElement?.tagName).toBe('DIV');
    expect(pill.hasAttribute('tabindex')).toBe(false);
  });

  it('renders an item with an unknown status without crashing', () => {
    render(<StatusCell items={[{ label: 'Whatever', status: '' }]} />);
    expect(screen.getByText('Whatever')).toBeTruthy();
  });
});
