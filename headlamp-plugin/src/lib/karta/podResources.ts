// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import type { ExtractedInstance, ResourceList } from './karta.types';

const GPU_RESOURCE = 'nvidia.com/gpu';

const MULTIPLIERS: Record<string, number> = {
  m: 1e-3,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
  Pi: 2 ** 50,
  Ei: 2 ** 60,
};

const QUANTITY = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?$/;

// A Kubernetes quantity as a plain number: cores for a CPU, bytes for memory.
// Undefined for anything that is not one.
export function parseQuantity(quantity: string | undefined): number | undefined {
  const match = quantity === undefined ? null : QUANTITY.exec(quantity.trim());
  if (!match) {
    return undefined;
  }
  return Number(match[1]) * (match[2] ? MULTIPLIERS[match[2]] : 1);
}

const trim = (value: number, decimals: number) => String(Number(value.toFixed(decimals)));

function formatCpu(cores: number): string {
  return cores < 1 ? `${trim(cores * 1000, 0)}m` : trim(cores, 2);
}

function formatMemory(bytes: number): string {
  const unit = (['Ti', 'Gi', 'Mi', 'Ki'] as const).find(name => bytes >= MULTIPLIERS[name]);
  return unit ? `${trim(bytes / MULTIPLIERS[unit], 1)} ${unit}` : `${trim(bytes, 0)} B`;
}

// What one pod of an instance asks for, such as "48 cpu · 192 Gi · 8 gpu /pod".
// A container that sets a limit and no request is scheduled by the limit, so
// the limit stands in for the missing request. Init containers are left out:
// they run before the others and do not add to what the pod holds.
// Undefined when the pod asks for none of the three.
export function podResourcesLabel(instance: ExtractedInstance | null): string | undefined {
  const containers = (instance?.podTemplateSpec?.spec ?? instance?.podSpec)?.containers ?? [];
  const sum = (resource: string) => {
    const amounts = containers.map(container => {
      const { requests, limits } = container.resources ?? {};
      const read = (list: ResourceList | undefined) => parseQuantity(list?.[resource]);
      return read(requests) ?? read(limits);
    });
    return amounts.some(amount => amount !== undefined)
      ? amounts.reduce<number>((total, amount) => total + (amount ?? 0), 0)
      : undefined;
  };

  const cpu = sum('cpu');
  const memory = sum('memory');
  const gpus = sum(GPU_RESOURCE);
  const parts = [
    cpu === undefined ? undefined : `${formatCpu(cpu)} cpu`,
    memory === undefined ? undefined : formatMemory(memory),
    gpus === undefined ? undefined : `${trim(gpus, 0)} gpu`,
  ].filter((part): part is string => part !== undefined);

  return parts.length > 0 ? `${parts.join(' · ')} /pod` : undefined;
}
