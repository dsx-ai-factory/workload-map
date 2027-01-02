// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { kubernetesConfig } from './kubernetes-limit.mjs';

// RENOVATE_PACKAGE_DIR must point to the version pinned in renovate.yaml.
// These tests use internal dist modules, so version bumps can require import updates.
assert(process.env.RENOVATE_PACKAGE_DIR, 'Set RENOVATE_PACKAGE_DIR to the installed Renovate package.');
const runtime = path.resolve(process.env.RENOVATE_PACKAGE_DIR);
const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(runtime, 'package.json'));
const { load: parseYaml } = require('js-yaml');
const loadRuntime = (file) => import(pathToFileURL(path.join(runtime, `dist/${file}.js`)).href);
const { init, levels } = await loadRuntime('logger/index');
await init();
levels('stdout', 'fatal');
const { getConfig } = await loadRuntime('config/defaults');
const { resolveConfigPresets } = await loadRuntime('config/presets/index');
const { mergeChildConfig } = await loadRuntime('config/utils');
const { applyPackageRules } = await loadRuntime('util/package-rules/index');
const { groupReleasesIntoBuckets } = await loadRuntime('workers/repository/process/lookup/bucket');
const { filterVersions } = await loadRuntime('workers/repository/process/lookup/filter');
const { filterInternalChecks } = await loadRuntime('workers/repository/process/lookup/filter-checks');
const { applyUpdateConfig } = await loadRuntime('workers/repository/updates/flatten');
const { generateUpdate } = await loadRuntime('workers/repository/process/lookup/generate');
const { isScheduledNow } = await loadRuntime('workers/repository/update/branch/schedule');
const { extractPackageFile } = await loadRuntime('modules/manager/gomod/extract');
const { applyConstraintsFiltering } = await loadRuntime('modules/datasource/common');
const { get: getVersioning } = await loadRuntime('modules/versioning/index');
const { checkMinimumReleaseAge } = await loadRuntime('util/minimum-release-age');
// Renovate imports the ESM build; the CommonJS build has a separate clock.
const { Settings } = await import(pathToFileURL(path.join(
  path.dirname(require.resolve('luxon/package.json')), 'build/es6/luxon.mjs',
)).href);

const raw = JSON.parse(readFileSync(path.join(root, 'renovate.json'), 'utf8'));
const config = mergeChildConfig(getConfig(), (await resolveConfigPresets(raw)).config);
const workflow = parseYaml(readFileSync(path.join(root, '.github/workflows/renovate.yaml'), 'utf8'));
const originalNow = Settings.now;
const now = Date.parse('2026-11-17T12:00:00Z');
mock.timers.enable({ apis: ['Date'], now });
Settings.now = () => now;
after(() => {
  Settings.now = originalNow;
  mock.timers.reset();
});

async function dependencyConfig(overrides = {}) {
  const input = {
    manager: 'gomod', datasource: 'go', versioning: 'gomod', depType: 'require',
    packageName: 'example.test/library', depName: 'example.test/library',
    currentVersion: 'v1.2.3', currentValue: 'v1.2.3', baseBranch: 'main',
    ...overrides,
  };
  if (input.isVulnerabilityAlert) input.force = config.vulnerabilityAlerts;
  return applyPackageRules(mergeChildConfig(config, input), 'test');
}

function release(version, ageHours = 72) {
  return { version, releaseTimestamp: new Date(now - ageHours * 60 * 60 * 1000).toISOString() };
}

async function selectedUpdates(input, releases) {
  const dependency = await dependencyConfig(input);
  const versioning = getVersioning(dependency.versioning);
  const buckets = groupReleasesIntoBuckets(dependency, dependency.currentVersion, structuredClone(releases), versioning);
  const updates = [];
  for (const [bucket, candidates] of Object.entries(buckets)) {
    candidates.sort((a, b) => versioning.sortVersions(a.version, b.version));
    const result = await filterInternalChecks(dependency, versioning, bucket, candidates);
    if (!result.release) continue;
    const update = await generateUpdate(dependency, dependency.currentValue, versioning, 'replace',
      dependency.currentVersion, bucket, result.release, new Set(releases.map((entry) => entry.version)));
    const effective = await applyPackageRules(mergeChildConfig(dependency, update), 'test-update');
    updates.push({ ...effective, pendingChecks: result.pendingChecks });
  }
  return updates.filter((update) => update.enabled !== false);
}

test('the test runtime matches the Renovate runner version', () => {
  const installed = JSON.parse(readFileSync(path.join(runtime, 'package.json'), 'utf8'));
  assert.equal(installed.version, String(workflow.jobs.renovate.env.RENOVATE_VERSION));
});

test('Go x security fixes share one branch per target', async () => {
  for (const baseBranch of ['main', 'release-0.3']) {
    // Renovate adds the target to the prefix when it scans multiple branches.
    const branchPrefix = `renovate/${baseBranch}-`;
    async function branch(depName, overrides = {}) {
      return applyUpdateConfig(await dependencyConfig({
        baseBranch, branchPrefix, depName, packageName: depName, updateType: 'minor',
        isVulnerabilityAlert: true, ...overrides,
      })).branchName;
    }
    const grouped = `${branchPrefix}golang-x-security`;
    for (const depName of ['golang.org/x/mod', 'golang.org/x/text', 'golang.org/x/net']) {
      assert.equal(await branch(depName), grouped);
    }
    assert.notEqual(await branch('golang.org/x/text', { isVulnerabilityAlert: false }), grouped);
    assert.equal(await branch('example.org/library'), `${branchPrefix}go-example.org-library-vulnerability`);
    assert.equal(await branch('golang.org/x/text', { manager: 'npm', datasource: 'npm' }),
      `${branchPrefix}npm-golang.org-x-text-vulnerability`);
  }
});

test('release branches preserve patches when newer minors exist', async (t) => {
  for (const baseBranch of ['v0.2', 'release-0.3', 'v1.10']) {
    for (const depName of ['example.test/library', 'k8s.io/apimachinery']) {
      await t.test(`${baseBranch}: ${depName}`, async () => {
        const updates = await selectedUpdates({ baseBranch, depName, packageName: depName },
          [release('v1.2.4'), release('v1.3.0')]);
        assert.deepEqual(updates.map((update) => update.newVersion), ['v1.2.4']);
        assert.equal(updates[0].pendingChecks, false);
      });
    }
  }
  const main = await selectedUpdates({}, [release('v1.2.4'), release('v1.3.0')]);
  assert.deepEqual(main.map((update) => update.newVersion), ['v1.3.0']);
});

test('Kubernetes follows the stable controller-runtime client-go minor', async () => {
  const steps = workflow.jobs.renovate.steps;
  assert.match(steps.find(s => s.id === 'kubernetes').run, /node hack\/renovate\/kubernetes-limit\.mjs/);
  assert.equal(steps.find(s => s.name === 'Run Renovate').env.RENOVATE_CONFIG, '${{ steps.kubernetes.outputs.config }}');

  function policy(client, runtime = {}, goVersion = '1.27.6') {
    return kubernetesConfig((...args) => {
      if (args[0] === 'list') return { Version: 'v0.25.3', Time: '2026-10-01T00:00:00Z', GoMod: 'runtime.mod', ...runtime };
      if (args.at(-1) === 'operator/go.mod') return { Go: '1.27.5' };
      return { Go: goVersion, Require: [{ Path: 'k8s.io/client-go', Version: client }] };
    });
  }
  async function candidates(extra, name, alert) {
    // GitHub and OSV append rules before lookup. Renovate then reapplies
    // the rules with the lookup results before it filters versions.
    const packageRules = [...extra.packageRules];
    if (alert) packageRules.push({
      matchPackageNames: [name], isVulnerabilityAlert: true, force: config.vulnerabilityAlerts, ...alert,
    });
    const initial = await dependencyConfig({
      depName: name, packageName: name, currentValue: 'v0.37.3', currentVersion: 'v0.37.3', packageRules,
    });
    const dep = await applyPackageRules(initial, 'source-url');
    const releases = [release('v0.37.4'), release('v0.38.0'), release('v0.39.0')];
    return filterVersions(dep, dep.currentVersion, 'v0.39.0', releases, getVersioning('gomod')).map(r => r.version);
  }

  const current = policy('v0.37.0');
  for (const name of ['api', 'apiextensions-apiserver', 'apimachinery', 'cli-runtime', 'client-go']) {
    assert.deepEqual(await candidates(current, 'k8s.io/' + name), ['v0.37.4']);
  }
  assert.deepEqual(await candidates(policy('v0.38.0'), 'k8s.io/client-go'), ['v0.37.4', 'v0.38.0']);
  for (const name of ['sigs.k8s.io/controller-runtime', 'k8s.io/utils', 'k8s.io/klog/v2']) {
    assert.deepEqual(await candidates(current, name), ['v0.37.4', 'v0.38.0', 'v0.39.0']);
  }
  assert.deepEqual(await candidates(current, 'k8s.io/api', { vulnerabilityFixVersion: 'v0.38.0' }),
    ['v0.37.4', 'v0.38.0', 'v0.39.0']);
  assert.deepEqual(await candidates(current, 'k8s.io/api', { allowedVersions: 'v0.38.0' }), ['v0.38.0']);
  for (const fallback of [
    policy(undefined), policy('v0.38.0-rc.1'), policy('v0.38.0', { Version: 'v0.26.0-rc.1' }),
    policy('v0.38.0', { Time: new Date(now).toISOString() }), policy('v0.38.0', {}, '1.28.0'),
    kubernetesConfig(() => { throw new Error('offline'); }),
  ]) {
    assert.deepEqual(await candidates(fallback, 'k8s.io/api'), ['v0.37.4']);
  }
});

test('release Kubernetes patches and digests share one branch', async () => {
  for (const baseBranch of ['v0.2', 'release-0.3']) {
    const branchPrefix = `renovate/${baseBranch}-`;
    const input = { baseBranch, branchPrefix };
    const depName = 'k8s.io/apimachinery';
    const [patch] = await selectedUpdates({ ...input, depName, packageName: depName },
      [release('v1.2.4'), release('v1.3.0')]);
    assert.equal(patch.newVersion, 'v1.2.4');
    const grouped = `${branchPrefix}kubernetes`;
    assert.equal(applyUpdateConfig(patch).branchName, grouped);

    for (const depName of ['k8s.io/utils', 'sigs.k8s.io/json']) {
      const digest = await dependencyConfig({ ...input, depName, packageName: depName, updateType: 'digest' });
      assert.equal(applyUpdateConfig(digest).branchName, grouped);
    }

    const security = await dependencyConfig({
      ...input, depName, packageName: depName, updateType: 'patch', isVulnerabilityAlert: true,
    });
    assert.equal(applyUpdateConfig(security).branchName,
      `${branchPrefix}go-k8s.io-apimachinery-vulnerability`);

    const other = await dependencyConfig({ ...input, updateType: 'patch' });
    assert.equal(applyUpdateConfig(other).branchName, `${branchPrefix}patch-go-modules`);
  }
});

test('Go versions keep a separate patch when a newer minor exists', async () => {
  const releases = [release('1.27.5'), release('1.28.0')];
  for (const manager of ['gomod', 'regex']) {
    const go = {
      manager, datasource: 'golang-version', versioning: 'semver',
      depType: manager === 'gomod' ? 'golang' : undefined,
      depName: 'go', packageName: 'go', currentValue: '1.27.4', currentVersion: '1.27.4',
    };
    const main = await selectedUpdates(go, releases);
    assert.deepEqual(Object.fromEntries(main.map((update) => [update.newVersion, applyUpdateConfig(update).branchName])), {
      '1.27.5': 'renovate/go-toolchain',
      '1.28.0': 'renovate/build-tools',
    });

    for (const baseBranch of ['v0.2', 'release-0.3']) {
      const upgrades = await selectedUpdates({ ...go, baseBranch }, releases);
      assert.deepEqual(upgrades.map((update) => update.newVersion), ['1.27.5']);
      assert.equal(applyUpdateConfig(upgrades[0]).branchName, 'renovate/patch-go-toolchain');
    }
  }

  const tool = { manager: 'regex', datasource: 'github-releases', depName: 'golangci-lint', packageName: 'golangci-lint' };
  assert.equal(applyUpdateConfig(await dependencyConfig({ ...tool, updateType: 'patch' })).branchName, 'renovate/build-tools');
  assert.notEqual(applyUpdateConfig(await dependencyConfig({ ...tool, updateType: 'major' })).branchName, 'renovate/build-tools');
});

test('Helm version updates share the build tools branch on main', async () => {
  const helm = { manager: 'github-actions', datasource: 'github-releases', depName: 'helm',
    packageName: 'helm/helm', updateType: 'patch' };
  const main = await dependencyConfig(helm);
  assert.equal(applyUpdateConfig(main).branchName, 'renovate/build-tools');
  assert(main.postUpgradeTasks.commands.includes('make generate-licenses'));

  const action = await dependencyConfig({
    ...helm, datasource: 'github-tags', depName: 'azure/setup-helm', packageName: 'azure/setup-helm',
  });
  assert.equal(applyUpdateConfig(action).branchName, 'renovate/github-actions');

  const release = await dependencyConfig({ ...helm, baseBranch: 'v0.3' });
  assert.equal(applyUpdateConfig(release).branchName, 'renovate/patch-github-actions');
});

test('indirect lookups remain enabled while routine updates stay disabled', async (t) => {
  for (const baseBranch of ['main', 'v0.3', 'release-0.3']) {
    for (const depName of ['example.test/library', 'k8s.io/apimachinery', 'sigs.k8s.io/yaml']) {
      await t.test(`${baseBranch}: ${depName}`, async () => {
        const input = { baseBranch, depName, packageName: depName, depType: 'indirect' };
        assert.equal((await dependencyConfig(input)).enabled, true, 'Security lookups must remain enabled');
        for (const updateType of [
          'major', 'minor', 'patch', 'pin', 'digest', 'pinDigest',
          'lockFileMaintenance', 'rollback', 'replacement',
        ]) {
          assert.equal((await dependencyConfig({ ...input, updateType })).enabled, false, updateType);
        }
        assert.deepEqual(await selectedUpdates(input, [release('v1.2.4'), release('v1.3.0')]), []);
      });
    }
  }
});

test('direct updates retain tidying across modules', async () => {
  for (const baseBranch of ['main', 'v0.2', 'v0.3', 'release-0.3']) {
    const dependency = await dependencyConfig({ baseBranch, updateType: 'patch' });
    assert.equal(dependency.enabled, true);
    assert(dependency.postUpdateOptions.includes('gomodTidy'));
    assert(dependency.postUpgradeTasks.commands.some((command) => command.split(' ').includes('generate-licenses')));
  }
});

test('routine Go upgrades wait exactly 48 hours', async (t) => {
  for (const updateType of ['major', 'minor', 'patch']) {
    const dependency = await dependencyConfig({ updateType });
    for (const [ageHours, pending] of [[0, true], [47.999, true], [48, false], [72, false]]) {
      await t.test(`${updateType} at ${ageHours} hours`, () => {
        const result = checkMinimumReleaseAge(dependency, release('v1.3.0', ageHours).releaseTimestamp);
        assert.equal(result.minimumReleaseAgeMs, 48 * 60 * 60 * 1000);
        assert.equal(result.isPending, pending);
      });
    }
    assert.equal(checkMinimumReleaseAge(dependency).isPending, true, 'Unknown release age must remain pending');
  }
});

test('candidate selection keeps young releases pending and chooses eligible older releases', async () => {
  const young = await selectedUpdates({}, [release('v1.2.4', 24)]);
  assert.equal(young[0].pendingChecks, true);
  const mixed = await selectedUpdates({}, [release('v1.2.4', 72), release('v1.2.5', 24)]);
  assert.equal(mixed[0].newVersion, 'v1.2.4');
  assert.equal(mixed[0].pendingChecks, false);
  const missing = await selectedUpdates({}, [{ version: 'v1.2.4' }]);
  assert.equal(missing[0].pendingChecks, true);
});

test('compatible security updates bypass the wait and release-branch minor restriction', async (t) => {
  for (const baseBranch of ['main', 'v0.3', 'release-0.3']) {
    for (const depType of ['require', 'indirect']) {
      await t.test(`${baseBranch}: ${depType}`, async () => {
        const updates = await selectedUpdates({ baseBranch, depType, isVulnerabilityAlert: true }, [release('v1.3.0', 1)]);
        assert.equal(updates[0].newVersion, 'v1.3.0');
        assert.equal(updates[0].pendingChecks, false);
        assert.equal(updates[0].minimumReleaseAge, null);
        assert.deepEqual(updates[0].schedule, []);
        assert.equal(updates[0].constraintsFiltering, 'strict');
        const major = await dependencyConfig({ baseBranch, depType, isVulnerabilityAlert: true, updateType: 'major' });
        assert.equal(major.enabled, false);
      });
    }
  }
});

test('indirect security fixes survive Kubernetes exclusions', async (t) => {
  for (const baseBranch of ['main', 'v0.3', 'release-0.3']) {
    for (const depName of ['k8s.io/kube-openapi', 'sigs.k8s.io/structured-merge-diff/v6', 'sigs.k8s.io/kustomize/api']) {
      await t.test(`${baseBranch}: ${depName}`, async () => {
        const updates = await selectedUpdates({ baseBranch, depName, packageName: depName,
          depType: 'indirect', isVulnerabilityAlert: true }, [release('v1.3.0', 1)]);
        assert.equal(updates[0].newVersion, 'v1.3.0');
        assert.equal(updates[0].pendingChecks, false);
      });
    }
  }
});

test('Go compatibility filtering uses each module directive before update classification', async (t) => {
  for (const goMinor of [26, 27]) {
    await t.test(`Go 1.${goMinor}`, async () => {
      const extracted = extractPackageFile(`module example.test/project\n\ngo 1.${goMinor}.3\n\nrequire example.test/library v1.2.3\n`);
      for (const isVulnerabilityAlert of [false, true]) {
        const dependency = await dependencyConfig({ isVulnerabilityAlert });
        const result = applyConstraintsFiltering({ releases: [
          { version: 'v1.2.4', constraints: { '%goMod': [`1.${goMinor - 1}.0`] } },
          { version: 'v1.2.5', constraints: { '%goMod': [`1.${goMinor}.9`] } },
          { version: 'v1.2.6', constraints: { '%goMod': [`1.${goMinor + 1}.0`] } },
          { version: 'v1.2.7' },
        ] }, { ...dependency, constraints: extracted.extractedConstraints,
          constraintsVersioning: extracted.constraintsVersioning });
        assert.deepEqual(result.releases.map((entry) => entry.version), ['v1.2.4', 'v1.2.5', 'v1.2.7']);
      }
    });
  }
});

test('Go toolchain and other ecosystems do not inherit the Go module wait', async (t) => {
  for (const [manager, datasource] of [
    ['gomod', 'golang-version'], ['regex', 'golang-version'], ['npm', 'npm'],
    ['github-actions', 'github-tags'], ['dockerfile', 'docker'],
  ]) {
    await t.test(`${manager}/${datasource}`, async () => {
      const dependency = await dependencyConfig({ manager, datasource, depName: 'example', packageName: 'example', updateType: 'patch' });
      assert.equal(checkMinimumReleaseAge(dependency, release('v1.2.4', 0).releaseTimestamp).isPending, false);
    });
  }
});

test('quarterly major windows and the security major restriction remain effective', async () => {
  const major = await dependencyConfig({ updateType: 'major' });
  const indirect = await dependencyConfig({ depType: 'indirect', updateType: 'major' });
  assert.equal(major.enabled, true);
  assert.equal(indirect.enabled, false);
  assert.equal(major.updateNotScheduled, false);
  try {
    for (const [date, scheduled] of [
      ['2027-01-01T00:00:00Z', true], ['2027-01-01T23:59:59Z', true],
      ['2027-01-02T00:00:00Z', false], ['2027-02-01T03:00:00Z', false],
      ['2027-04-01T03:00:00Z', true], ['2027-07-01T03:00:00Z', true],
      ['2027-10-01T03:00:00Z', true], ['2026-11-17T12:00:00Z', false],
    ]) {
      Settings.now = () => Date.parse(date);
      assert.equal(isScheduledNow(major), scheduled, date);
    }
  } finally {
    Settings.now = () => now;
  }
  assert.equal((await dependencyConfig({ baseBranch: 'v0.3', updateType: 'major' })).enabled, false);
});

test('all ecosystems retain license generation and permitted commands', async (t) => {
  const allowed = JSON.parse(workflow.jobs.renovate.steps.find((step) => step.name === 'Run Renovate').env.RENOVATE_ALLOWED_COMMANDS);
  const installer = workflow.jobs.renovate.steps.find((step) => step.name === 'Install Go module synchronizer');
  const install = installer.run.match(/^install -m \d+ (\S+) (\S+)$/);
  assert(install, 'Expected a source and destination for the helper installation');
  assert(readFileSync(path.join(root, install[1])).length > 0);
  const synchronize = `bash ${install[2]}`;
  const inventoryModules = [...readFileSync(path.join(root, 'Makefile'), 'utf8')
    .matchAll(/\(cd (\S+) && go mod download -json\)/g)].map((match) => match[1]);
  assert(inventoryModules.length > 1, 'Expected the license inventory modules');
  for (const [manager, datasource] of [['gomod', 'go'], ['npm', 'npm'], ['github-actions', 'github-tags'], ['dockerfile', 'docker'], ['custom.regex', 'go']]) {
    await t.test(manager, async () => {
      for (const baseBranch of ['main', 'v0.2', 'release-0.2', 'v0.3', 'release-0.3', 'v0.4']) {
        for (const isVulnerabilityAlert of [false, true]) {
          const dependency = await dependencyConfig({ manager, datasource, baseBranch, isVulnerabilityAlert, updateType: 'patch' });
          const commands = dependency.postUpgradeTasks.commands;
          const syncCommands = commands.filter((command) => command.startsWith(synchronize));
          const expectedFilters = ['**/go.mod', '**/go.sum'];
          if (['gomod', 'custom.regex'].includes(manager)) {
            if (/^(v|release-)0\.[0-2]$/.test(baseBranch)) {
              expectedFilters.push('pkg/**', 'charts/karta/crds/**');
            } else {
              expectedFilters.push('karta/sdk/**');
              if (!/^(v|release-)0\.3$/.test(baseBranch)) {
                expectedFilters.push('dsx-workload-exporter/**/*_mock.go');
              }
              expectedFilters.push('charts/karta/crds/**', 'docs/catalog/**');
            }
          }
          expectedFilters.push('NOTICE', 'THIRD_PARTY_LICENSES');
          assert.deepEqual(dependency.postUpgradeTasks.fileFilters, expectedFilters, `${manager} on ${baseBranch}`);
          assert.equal(dependency.postUpgradeTasks.executionMode, 'branch');
          if (manager === 'gomod' && !/^(v|release-)0\.[0-2]$/.test(baseBranch)) {
            const modules = ['v0.3', 'release-0.3'].includes(baseBranch)
              ? ['karta/sdk', 'cli', 'karta-wasm'] : inventoryModules;
            assert.equal(commands[0], `${synchronize} ${modules.join(' ')}`);
            assert.equal(syncCommands.length, 1);
          } else {
            assert.equal(syncCommands.length, 0, `${manager} on ${baseBranch} must not synchronize modules`);
          }
          assert(commands.some((command) => command.split(' ').includes('generate-licenses')));
          for (const command of commands) {
            assert(allowed.some((pattern) => new RegExp(pattern).test(command)), `${baseBranch}: ${command}`);
          }
        }
      }
    });
  }
});
