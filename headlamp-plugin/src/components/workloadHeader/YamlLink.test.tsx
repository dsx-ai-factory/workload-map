// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const { launch, close } = vi.hoisted(() => ({ launch: vi.fn(), close: vi.fn() }));

vi.mock('@iconify/react', () => ({ Icon: () => null }));
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({ Activity: { launch, close } }));
vi.mock('@kinvolk/headlamp-plugin/lib/CommonComponents', () => ({
  EditorDialog: () => null,
}));

import { YamlLink } from './YamlLink';

const item: any = {
  cluster: 'prod',
  metadata: { name: 'bert', uid: 'uid-1' },
  jsonData: { kind: 'PyTorchJob' },
};

describe('YamlLink', () => {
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

    launch.mock.calls[0][0].content.props.onClose();

    expect(close).toHaveBeenCalledWith('yaml-uid-1');
  });
});
