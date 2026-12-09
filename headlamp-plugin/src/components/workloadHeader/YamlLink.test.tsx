// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { launch, close } = vi.hoisted(() => ({ launch: vi.fn(), close: vi.fn() }));

vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({ Activity: { launch, close } }));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  EditorDialog: ({ onClose }: any) => (
    <div>
      <button className="MuiButton-containedPrimary">Upload File/URL</button>
      <button className="MuiButton-containedSecondary" onClick={onClose}>
        Close
      </button>
    </div>
  ),
}));

import { YamlLink } from './YamlLink';

const item: any = {
  cluster: 'prod',
  metadata: { name: 'bert', uid: 'uid-1' },
  jsonData: { kind: 'PyTorchJob' },
};

describe('YamlLink', () => {
  beforeEach(() => {
    launch.mockClear();
    close.mockClear();
  });

  it('is a text button named YAML', () => {
    render(<YamlLink item={item} />);

    expect(screen.getByRole('button', { name: 'YAML' })).toBeTruthy();
  });

  it('opens the YAML of the workload full size, for its cluster', () => {
    render(<YamlLink item={item} />);

    fireEvent.click(screen.getByRole('button', { name: 'YAML' }));

    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'yaml-uid-1',
        title: 'bert',
        cluster: 'prod',
        location: 'full',
      })
    );
  });

  it('closes the view it opened', () => {
    render(<YamlLink item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'YAML' }));

    render(launch.mock.calls.at(-1)![0].content);
    fireEvent.click(screen.getByText('Close'));

    expect(close).toHaveBeenCalledWith('yaml-uid-1');
  });

  it('hides the upload button, which a view that cannot save has no use for', () => {
    render(<YamlLink item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'YAML' }));

    render(launch.mock.calls.at(-1)![0].content);

    expect(getComputedStyle(screen.getByText('Upload File/URL')).display).toBe('none');
    expect(getComputedStyle(screen.getByText('Close')).display).not.toBe('none');
  });

  it('gives the editor the full height of the view', () => {
    render(<YamlLink item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'YAML' }));

    const { container } = render(launch.mock.calls.at(-1)![0].content);

    expect(getComputedStyle(container.firstElementChild as Element).height).toBe('100%');
  });
});
