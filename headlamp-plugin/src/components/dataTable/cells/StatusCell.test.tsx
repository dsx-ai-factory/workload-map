// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@iconify/react', () => ({ Icon: ({ icon }: any) => <i data-icon={icon} /> }));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  StatusLabel: ({ status, children }: any) => <span data-status={status}>{children}</span>,
}));

vi.mock('../../definitionName/DefinitionNameLink', () => ({
  DefinitionNameLink: ({ cluster, name }: any) => <a href={`/${cluster}/${name}`}>{name}</a>,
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

  it('draws a phase as a chip of its hue, in the given order, with the alert icon on an adverse one', () => {
    const { container } = render(
      <StatusCell
        items={[
          { label: 'Failed', status: 'error', color: 'red' },
          { label: 'Degraded', status: 'warning', color: 'orange' },
          { label: 'Running', status: 'success', color: 'green' },
        ]}
      />
    );

    const chips = [...container.querySelectorAll('[data-phase]')];
    expect(chips.map(chip => chip.getAttribute('data-phase'))).toEqual([
      'Failed',
      'Degraded',
      'Running',
    ]);
    expect(container.querySelectorAll('[data-status]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-icon="mdi:alert-outline"]')).toHaveLength(2);
  });

  it('shows the tooltip of Undefined and a link to its definition beside it', () => {
    render(
      <StatusCell
        items={[
          {
            label: 'Undefined',
            status: '',
            color: 'grey',
            tooltip: 'No status mapping matched',
            definition: { cluster: 'local', name: 'pytorchjob' },
          },
        ]}
      />
    );

    expect(
      screen.getByRole('button', { name: 'Undefined', description: 'No status mapping matched' })
    ).toBeTruthy();
    const link = screen.getByRole('link', { name: 'pytorchjob' });
    expect(link.parentElement?.textContent).toBe('Definition: pytorchjob');
    expect(link.getAttribute('href')).toBe('/local/pytorchjob');
    // Beside the chip and out of the tooltip, so the keyboard reaches it.
    expect(link.closest('[role="button"]')).toBeNull();
  });

  it('shows Undefined without a link when no definition can be opened', () => {
    render(
      <StatusCell
        items={[
          { label: 'Undefined', status: '', color: 'grey', tooltip: 'No status mapping matched' },
        ]}
      />
    );

    expect(screen.getByRole('button', { name: 'Undefined' })).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
