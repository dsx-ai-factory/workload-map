// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import type { ExtractedInstance, ResourceList } from './karta.types';
import { parseQuantity, podResourcesLabel } from './podResources';

function instance(
  ...containers: { requests?: ResourceList; limits?: ResourceList }[]
): ExtractedInstance {
  return {
    podTemplateSpec: {
      spec: { containers: containers.map(resources => ({ name: 'c', resources })) },
    },
  };
}

describe('parseQuantity', () => {
  it.each([
    ['8', 8],
    ['0.5', 0.5],
    ['500m', 0.5],
    ['10m', 0.01],
    ['64Gi', 64 * 2 ** 30],
    ['512Mi', 512 * 2 ** 20],
    ['1k', 1000],
    ['2G', 2e9],
    ['1e3', 1000],
    ['1E', 1e18],
    [' 4 ', 4],
  ])('reads %s', (quantity, expected) => {
    expect(parseQuantity(quantity)).toBe(expected);
  });

  it.each([[undefined], [''], ['abc'], ['1Zi'], ['Gi'], ['1.2.3']])(
    'is undefined for %s',
    quantity => {
      expect(parseQuantity(quantity)).toBeUndefined();
    }
  );
});

describe('podResourcesLabel', () => {
  it('is undefined without an instance, a pod spec, or any request', () => {
    expect(podResourcesLabel(null)).toBeUndefined();
    expect(podResourcesLabel({})).toBeUndefined();
    expect(podResourcesLabel(instance({}))).toBeUndefined();
    expect(podResourcesLabel(instance({ requests: { 'example.com/other': '1' } }))).toBeUndefined();
  });

  it('shows cpu, memory and gpu per pod', () => {
    expect(
      podResourcesLabel(
        instance({ requests: { cpu: '48', memory: '192Gi', 'nvidia.com/gpu': '8' } })
      )
    ).toBe('48 cpu · 192 Gi · 8 gpu /pod');
  });

  it('adds up the containers of a pod', () => {
    expect(
      podResourcesLabel(
        instance(
          { requests: { cpu: '2', memory: '4Gi' } },
          { requests: { cpu: '500m', memory: '512Mi' } }
        )
      )
    ).toBe('2.5 cpu · 4.5 Gi /pod');
  });

  it('uses the limit of a container that has no request', () => {
    expect(
      podResourcesLabel(
        instance({ limits: { cpu: '500m', memory: '512Mi' } }, { requests: { cpu: '1' } })
      )
    ).toBe('1.5 cpu · 512 Mi /pod');
  });

  it('prefers the request over the limit', () => {
    expect(podResourcesLabel(instance({ requests: { cpu: '1' }, limits: { cpu: '4' } }))).toBe(
      '1 cpu /pod'
    );
  });

  it('shows only what the pod asks for', () => {
    expect(podResourcesLabel(instance({ requests: { 'nvidia.com/gpu': '1' } }))).toBe('1 gpu /pod');
    expect(podResourcesLabel(instance({ requests: { memory: '16Mi' } }))).toBe('16 Mi /pod');
  });

  it('shows small cpu in millicores and small memory in bytes', () => {
    expect(podResourcesLabel(instance({ requests: { cpu: '10m' } }))).toBe('10m cpu /pod');
    expect(podResourcesLabel(instance({ requests: { memory: '512' } }))).toBe('512 B /pod');
  });

  it('reads the containers of a fragmented pod spec, and its single container', () => {
    const resources = (cpu: string) => ({ resources: { requests: { cpu } } });

    expect(
      podResourcesLabel({ fragmentedPodSpec: { containers: [resources('2'), resources('1')] } })
    ).toBe('3 cpu /pod');
    expect(podResourcesLabel({ fragmentedPodSpec: { container: resources('4') } })).toBe(
      '4 cpu /pod'
    );
  });

  it('reads the resources of the pod as a whole from a fragmented pod spec', () => {
    expect(
      podResourcesLabel({
        fragmentedPodSpec: { resources: { requests: { cpu: '2', memory: '4Gi' } } },
      })
    ).toBe('2 cpu · 4 Gi /pod');
  });

  it('rolls a rounded value up to the next unit', () => {
    expect(podResourcesLabel(instance({ requests: { memory: '1023.6' } }))).toBe('1 Ki /pod');
    expect(podResourcesLabel(instance({ requests: { cpu: '999.6m' } }))).toBe('1 cpu /pod');
    expect(podResourcesLabel(instance({ requests: { memory: '1073699000' } }))).toBe('1 Gi /pod');
  });

  it('reads a bare pod spec as well as a template', () => {
    expect(
      podResourcesLabel({ podSpec: { containers: [{ resources: { requests: { cpu: '3' } } }] } })
    ).toBe('3 cpu /pod');
  });
});
