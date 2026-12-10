// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { crdGet } = vi.hoisted(() => ({ crdGet: vi.fn() }));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  K8s: { ResourceClasses: { CustomResourceDefinition: { useGet: crdGet } } },
}));
vi.mock('../../lib/karta/definitions', () => ({ KARTA_CRD_NAME: 'kartas.run.ai' }));

import { KartaCRDFetcher } from './KartaCRDFetcher';

const loaded = [{ metadata: { name: 'kartas.run.ai' } }, null];

beforeEach(() => crdGet.mockReset());

describe('KartaCRDFetcher', () => {
  it('reads the Karta CRD of its cluster', () => {
    crdGet.mockReturnValue(loaded);

    render(<KartaCRDFetcher cluster="prod" onReadable={vi.fn()} />);

    expect(crdGet).toHaveBeenCalledWith('kartas.run.ai', undefined, { cluster: 'prod' });
  });

  it('reports a cluster as readable once the CRD is read', () => {
    crdGet.mockReturnValue(loaded);
    const onReadable = vi.fn();

    render(<KartaCRDFetcher cluster="prod" onReadable={onReadable} />);

    expect(onReadable).toHaveBeenLastCalledWith('prod', true);
  });

  it.each([
    ['is denied', [null, { status: 403 }]],
    ['has not loaded', [null, null]],
  ])('reports a cluster as not readable while the CRD %s', (_case, result) => {
    crdGet.mockReturnValue(result);
    const onReadable = vi.fn();

    render(<KartaCRDFetcher cluster="prod" onReadable={onReadable} />);

    expect(onReadable).toHaveBeenLastCalledWith('prod', false);
  });

  // Headlamp can hand back the cached CRD together with the fresh refusal.
  it.each([[403], [404]])(
    'reports a cluster as not readable when the cached CRD comes with a fresh %s',
    status => {
      crdGet.mockReturnValue([{ metadata: { name: 'kartas.run.ai' } }, { status }]);
      const onReadable = vi.fn();

      render(<KartaCRDFetcher cluster="prod" onReadable={onReadable} />);

      expect(onReadable).toHaveBeenLastCalledWith('prod', false);
    }
  );

  it('keeps a cluster readable when the cached CRD comes with a failed refresh', () => {
    crdGet.mockReturnValue([{ metadata: { name: 'kartas.run.ai' } }, { status: 503 }]);
    const onReadable = vi.fn();

    render(<KartaCRDFetcher cluster="prod" onReadable={onReadable} />);

    expect(onReadable).toHaveBeenLastCalledWith('prod', true);
  });

  // A cluster that leaves the selection must not stay linked.
  it('reports the cluster as not readable when it unmounts', () => {
    crdGet.mockReturnValue(loaded);
    const onReadable = vi.fn();

    const view = render(<KartaCRDFetcher cluster="prod" onReadable={onReadable} />);
    view.unmount();

    expect(onReadable).toHaveBeenLastCalledWith('prod', false);
  });

  it('reports the new answer when the CRD becomes readable', () => {
    crdGet.mockReturnValue([null, null]);
    const onReadable = vi.fn();
    const view = render(<KartaCRDFetcher cluster="prod" onReadable={onReadable} />);

    crdGet.mockReturnValue(loaded);
    view.rerender(<KartaCRDFetcher cluster="prod" onReadable={onReadable} />);

    expect(onReadable).toHaveBeenLastCalledWith('prod', true);
  });

  describe('reporting a fault', () => {
    const fault = Object.assign(new Error('HTTP 503'), { status: 503 });

    it('reports a read that failed for a reason asking again may fix', () => {
      crdGet.mockReturnValue([null, fault]);
      const onError = vi.fn();

      render(<KartaCRDFetcher cluster="prod" onReadable={vi.fn()} onError={onError} />);

      expect(onError).toHaveBeenLastCalledWith('prod', fault);
    });

    it.each([
      ['is denied', [null, { status: 403, message: 'forbidden' }]],
      ['is not found', [null, { status: 404, message: 'not found' }]],
      ['has not loaded', [null, null]],
      ['is read', loaded],
    ])('reports no fault while the CRD %s', (_case, result) => {
      crdGet.mockReturnValue(result);
      const onError = vi.fn();

      render(<KartaCRDFetcher cluster="prod" onReadable={vi.fn()} onError={onError} />);

      expect(onError).toHaveBeenLastCalledWith('prod', null);
    });

    it('reports no fault when a refresh failed behind a CRD that was read', () => {
      crdGet.mockReturnValue([{ metadata: { name: 'kartas.run.ai' } }, fault]);
      const onError = vi.fn();

      render(<KartaCRDFetcher cluster="prod" onReadable={vi.fn()} onError={onError} />);

      expect(onError).toHaveBeenLastCalledWith('prod', null);
    });

    it('clears the fault when the read recovers, and when it unmounts', () => {
      crdGet.mockReturnValue([null, fault]);
      const onError = vi.fn();
      const view = render(
        <KartaCRDFetcher cluster="prod" onReadable={vi.fn()} onError={onError} />
      );

      crdGet.mockReturnValue(loaded);
      view.rerender(<KartaCRDFetcher cluster="prod" onReadable={vi.fn()} onError={onError} />);
      expect(onError).toHaveBeenLastCalledWith('prod', null);

      crdGet.mockReturnValue([null, fault]);
      view.rerender(<KartaCRDFetcher cluster="prod" onReadable={vi.fn()} onError={onError} />);
      view.unmount();
      expect(onError).toHaveBeenLastCalledWith('prod', null);
    });

    it('does not need a reporter', () => {
      crdGet.mockReturnValue([null, fault]);

      expect(() => render(<KartaCRDFetcher cluster="prod" onReadable={vi.fn()} />)).not.toThrow();
    });
  });
});
