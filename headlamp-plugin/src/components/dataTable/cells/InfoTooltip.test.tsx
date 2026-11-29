// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { InfoNote, InfoTooltip, LoadingDots } from './InfoTooltip';

describe('InfoTooltip', () => {
  it('puts its content in a tab stop with the tooltip as its description', () => {
    render(<InfoTooltip tooltip="boom">content</InfoTooltip>);
    const stop = screen.getByText('content');
    expect(stop.getAttribute('tabindex')).toBe('0');
    expect(stop.getAttribute('title')).toBe('boom');
  });

  it('does not claim to be a button or replace the visible name', () => {
    render(<InfoTooltip tooltip="boom">content</InfoTooltip>);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('content').hasAttribute('aria-label')).toBe(false);
  });

  it('passes the style on to the tab stop', () => {
    render(
      <InfoTooltip tooltip="b" style={{ opacity: 0.5 }}>
        x
      </InfoTooltip>
    );
    expect(screen.getByText('x').style.opacity).toBe('0.5');
  });
});

describe('InfoNote', () => {
  it('is a button named by its label, with the tooltip as its description', () => {
    render(<InfoNote label="Not installed" tooltip="No CRD" />);
    const note = screen.getByRole('button', { name: 'Not installed' });
    expect(note.getAttribute('title')).toBe('No CRD');
    expect(note.textContent).toBe('');
  });

  it('shows the tooltip on click and hides it on the next click', async () => {
    render(<InfoNote label="Not installed" tooltip="No CRD" />);
    const note = screen.getByRole('button', { name: 'Not installed' });
    fireEvent.click(note);
    expect(await screen.findByRole('tooltip')).toBeTruthy();
    fireEvent.click(note);
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  });
});

describe('LoadingDots', () => {
  it('is a status named loading, with the reason as hover text', () => {
    render(<LoadingDots reason="Waiting for something" />);
    const dots = screen.getByRole('status', { name: 'loading' });
    expect(dots.getAttribute('title')).toBe('Waiting for something');
  });
});
