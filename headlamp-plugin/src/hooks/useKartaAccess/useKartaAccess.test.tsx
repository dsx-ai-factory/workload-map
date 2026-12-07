// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getAuthorization } = vi.hoisted(() => ({ getAuthorization: vi.fn() }));
vi.mock('../../lib/karta/definitions', () => ({ KartaCR: { getAuthorization } }));

import { accessKey } from '../../components/definitionName/KartaAccessContext';
import { useKartaAccess } from './useKartaAccess';

const allowed = { status: { allowed: true } };
const denied = { status: { allowed: false } };

beforeEach(() => {
  getAuthorization.mockReset();
  getAuthorization.mockResolvedValue(allowed);
});

describe('useKartaAccess', () => {
  it('asks to get the named Karta on its cluster and keeps the answer by cluster and name', async () => {
    const { result } = renderHook(() => useKartaAccess(['west']));

    await act(async () => result.current.request('west', 'x'));

    expect(getAuthorization).toHaveBeenCalledWith('get', { name: 'x' }, 'west');
    expect(result.current.states.get(accessKey('west', 'x'))).toBe('allowed');
    expect(result.current.states.has(accessKey('east', 'x'))).toBe(false);
  });

  it('asks once per name however often it is asked, in flight or after', async () => {
    const { result } = renderHook(() => useKartaAccess(['west']));

    await act(async () => {
      result.current.request('west', 'x');
      result.current.request('west', 'x');
    });
    await act(async () => result.current.request('west', 'x'));

    expect(getAuthorization).toHaveBeenCalledTimes(1);
  });

  it('keeps a denial as an answer', async () => {
    getAuthorization.mockResolvedValue(denied);
    const { result } = renderHook(() => useKartaAccess(['west']));

    await act(async () => result.current.request('west', 'x'));
    await act(async () => result.current.request('west', 'x'));

    expect(result.current.states.get(accessKey('west', 'x'))).toBe('denied');
    expect(getAuthorization).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a request that throws', () => Promise.reject(new Error('503'))],
    [
      'an authorizer that could not decide',
      () => Promise.resolve({ status: { allowed: false, evaluationError: 'timeout' } }),
    ],
    ['a review with no verdict', () => Promise.resolve({})],
  ])('records %s as failed', async (_case, answer) => {
    getAuthorization.mockImplementation(answer);
    const { result } = renderHook(() => useKartaAccess(['west']));

    await act(async () => result.current.request('west', 'x'));

    expect(result.current.states.get(accessKey('west', 'x'))).toBe('failed');
  });

  it('does not ask again for a failed name until its cluster is retried', async () => {
    getAuthorization.mockRejectedValueOnce(new Error('503'));
    const { result, rerender } = renderHook(
      ({ attempts }) => useKartaAccess(['west', 'east'], attempts),
      { initialProps: { attempts: new Map<string, number>() } }
    );
    await act(async () => {
      result.current.request('west', 'x');
      result.current.request('east', 'x');
    });
    getAuthorization.mockRejectedValue(new Error('503'));
    await act(async () => result.current.request('west', 'x'));
    expect(getAuthorization).toHaveBeenCalledTimes(2);

    await act(async () => rerender({ attempts: new Map([['west', 1]]) }));

    expect(result.current.states.has(accessKey('west', 'x'))).toBe(false);
    expect(result.current.states.get(accessKey('east', 'x'))).toBe('allowed');
    getAuthorization.mockResolvedValue(allowed);
    await act(async () => result.current.request('west', 'x'));
    expect(result.current.states.get(accessKey('west', 'x'))).toBe('allowed');
  });

  it('keeps an answer through a retry of its cluster', async () => {
    const { result, rerender } = renderHook(({ attempts }) => useKartaAccess(['west'], attempts), {
      initialProps: { attempts: new Map<string, number>() },
    });
    await act(async () => result.current.request('west', 'x'));

    await act(async () => rerender({ attempts: new Map([['west', 1]]) }));

    expect(result.current.states.get(accessKey('west', 'x'))).toBe('allowed');
  });

  it('forgets the answers of a cluster that leaves the selection', async () => {
    const { result, rerender } = renderHook(({ clusters }) => useKartaAccess(clusters), {
      initialProps: { clusters: ['west', 'east'] },
    });
    await act(async () => {
      result.current.request('west', 'x');
      result.current.request('east', 'x');
    });

    await act(async () => rerender({ clusters: ['west'] }));

    expect(result.current.states.has(accessKey('east', 'x'))).toBe(false);
    expect(result.current.states.get(accessKey('west', 'x'))).toBe('allowed');
  });

  it('runs at most six reviews at once and starts the rest as they finish', async () => {
    const resolvers: ((review: object) => void)[] = [];
    getAuthorization.mockImplementation(() => new Promise(resolve => resolvers.push(resolve)));
    const { result } = renderHook(() => useKartaAccess(['west']));

    await act(async () => {
      for (let n = 0; n < 10; n++) {
        result.current.request('west', `k${n}`);
      }
    });
    expect(getAuthorization).toHaveBeenCalledTimes(6);

    await act(async () => resolvers[0](allowed));
    expect(getAuthorization).toHaveBeenCalledTimes(7);

    await act(async () => resolvers.slice(1).forEach(resolve => resolve(allowed)));
    await act(async () => resolvers.slice(7).forEach(resolve => resolve(allowed)));
    expect(getAuthorization).toHaveBeenCalledTimes(10);
    expect(result.current.states.get(accessKey('west', 'k9'))).toBe('allowed');
  });

  it('drops an answer that lands after its cluster left the selection', async () => {
    let answer: (review: object) => void = () => undefined;
    getAuthorization.mockReturnValue(new Promise(resolve => (answer = resolve)));
    const { result, rerender } = renderHook(({ clusters }) => useKartaAccess(clusters), {
      initialProps: { clusters: ['west'] },
    });
    await act(async () => result.current.request('west', 'x'));
    await act(async () => rerender({ clusters: [] }));

    await act(async () => answer(allowed));

    expect(result.current.states.has(accessKey('west', 'x'))).toBe(false);
  });

  describe('when the selection changes while checks are queued', () => {
    const names = Array.from({ length: 12 }, (_, n) => `k${n}`);

    it('does not start the queued checks of a cluster that left the selection', async () => {
      const resolvers: ((review: object) => void)[] = [];
      getAuthorization.mockImplementation(() => new Promise(resolve => resolvers.push(resolve)));
      const { result, rerender } = renderHook(({ clusters }) => useKartaAccess(clusters), {
        initialProps: { clusters: ['west'] },
      });
      await act(async () => names.forEach(name => result.current.request('west', name)));
      expect(getAuthorization).toHaveBeenCalledTimes(6);

      await act(async () => rerender({ clusters: ['east'] }));
      await act(async () => resolvers.forEach(resolve => resolve(allowed)));
      await act(async () => {});

      expect(getAuthorization).toHaveBeenCalledTimes(6);
    });

    it('skips the queued checks of the cluster that left and runs those of the one that stayed, six at a time', async () => {
      const resolvers: { cluster: string; resolve: (review: object) => void }[] = [];
      let open = 0;
      let peak = 0;
      getAuthorization.mockImplementation(
        (_verb: string, _attrs: unknown, cluster: string) =>
          new Promise(resolve => {
            open++;
            peak = Math.max(peak, open);
            resolvers.push({
              cluster,
              resolve: review => {
                open--;
                resolve(review);
              },
            });
          })
      );
      const { result, rerender } = renderHook(({ clusters }) => useKartaAccess(clusters), {
        initialProps: { clusters: ['west', 'east'] },
      });
      await act(async () => {
        names.forEach(name => result.current.request('west', name));
        names.forEach(name => result.current.request('east', name));
      });
      await act(async () => rerender({ clusters: ['east'] }));

      for (let round = 0; round < 6 && resolvers.length < 18; round++) {
        await act(async () => resolvers.splice(0).forEach(({ resolve }) => resolve(allowed)));
      }

      const asked = getAuthorization.mock.calls.map(call => call[2]);
      expect(asked.filter(cluster => cluster === 'west')).toHaveLength(6);
      expect(asked.filter(cluster => cluster === 'east')).toHaveLength(12);
      expect(peak).toBeLessThanOrEqual(6);
      expect(result.current.states.get(accessKey('east', 'k11'))).toBe('allowed');
    });

    it('does not start the queued checks after it unmounts', async () => {
      const resolvers: ((review: object) => void)[] = [];
      getAuthorization.mockImplementation(() => new Promise(resolve => resolvers.push(resolve)));
      const { result, unmount } = renderHook(() => useKartaAccess(['west']));
      await act(async () => names.forEach(name => result.current.request('west', name)));

      unmount();
      await act(async () => resolvers.forEach(resolve => resolve(allowed)));

      expect(getAuthorization).toHaveBeenCalledTimes(6);
    });

    it('takes an answer only from the visit that asked for it', async () => {
      const first: ((review: object) => void)[] = [];
      getAuthorization.mockImplementationOnce(() => new Promise(resolve => first.push(resolve)));
      const { result, rerender } = renderHook(({ clusters }) => useKartaAccess(clusters), {
        initialProps: { clusters: ['west'] },
      });
      await act(async () => result.current.request('west', 'x'));
      await act(async () => rerender({ clusters: ['east'] }));
      await act(async () => rerender({ clusters: ['west'] }));
      getAuthorization.mockResolvedValue(allowed);
      await act(async () => result.current.request('west', 'x'));
      expect(result.current.states.get(accessKey('west', 'x'))).toBe('allowed');

      await act(async () => first[0](denied));

      expect(result.current.states.get(accessKey('west', 'x'))).toBe('allowed');
    });

    it('takes a delayed denial of an earlier visit as nothing while the new visit is still asking', async () => {
      const calls: ((review: object) => void)[] = [];
      getAuthorization.mockImplementation(() => new Promise(resolve => calls.push(resolve)));
      const { result, rerender } = renderHook(({ clusters }) => useKartaAccess(clusters), {
        initialProps: { clusters: ['west'] },
      });
      await act(async () => result.current.request('west', 'x'));
      await act(async () => rerender({ clusters: ['east'] }));
      await act(async () => rerender({ clusters: ['west'] }));
      await act(async () => result.current.request('west', 'x'));
      expect(calls).toHaveLength(2);

      await act(async () => calls[0](denied));
      expect(result.current.states.has(accessKey('west', 'x'))).toBe(false);

      await act(async () => calls[1](allowed));
      expect(result.current.states.get(accessKey('west', 'x'))).toBe('allowed');
    });
  });
});
