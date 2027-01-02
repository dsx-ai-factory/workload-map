// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Grouping alone cannot stop client-go from moving before controller-runtime.
import { execFileSync } from 'node:child_process';

function goJSON(...args) {
  return JSON.parse(execFileSync('go', args, { encoding: 'utf8', timeout: 30000 }));
}

function goMinor(version) {
  const match = /^1\.(\d+)(?:\.\d+)?$/.exec(version);
  if (!match) throw new Error('Missing or unexpected Go version');
  return Number(match[1]);
}

export function kubernetesConfig(go = goJSON) {
  // Keep patches available if the module proxy fails or the release is too new.
  let allowedVersions = '{{major}}.{{minor}}.x';
  try {
    const runtime = go('list', '-m', '-json', 'sigs.k8s.io/controller-runtime@latest');
    const age = Date.now() - Date.parse(runtime.Time);
    if (!/^v\d+\.\d+\.\d+$/.test(runtime.Version) || !Number.isFinite(age) || age < 48 * 60 * 60 * 1000) {
      throw new Error('controller-runtime needs a stable release at least two days old');
    }
    const { Require, Go } = go('mod', 'edit', '-json', runtime.GoMod);
    // Renovate skips controller-runtime if it requires a newer Go minor.
    const operator = go('mod', 'edit', '-json', 'operator/go.mod');
    if (goMinor(Go) > goMinor(operator.Go)) throw new Error('controller-runtime requires a newer Go minor');
    const client = Require.find(dep => dep.Path === 'k8s.io/client-go');
    const match = /^v0\.(\d+)\.\d+$/.exec(client?.Version);
    if (!match) throw new Error('Missing or unexpected client-go version');
    allowedVersions = '<0.' + (Number(match[1]) + 1) + '.0';
  } catch (error) {
    console.error('Kubernetes patches only:', error.message);
  }
  const kubernetes = {
    matchManagers: ['gomod'],
    matchPackageNames: [
      'k8s.io/api', 'k8s.io/apiextensions-apiserver', 'k8s.io/apimachinery',
      'k8s.io/cli-runtime', 'k8s.io/client-go',
    ],
  };
  return { packageRules: [
    { ...kubernetes, allowedVersions },
    // Renovate appends GitHub alert rules after the repository rules. Clear
    // the earlier limit when Renovate reapplies the rules after lookup.
    { ...kubernetes, matchJsonata: ['isVulnerabilityAlert = true and $exists(vulnerabilityFixVersion)'], allowedVersions: '*' },
  ] };
}

if (import.meta.main) console.log(JSON.stringify(kubernetesConfig()));
