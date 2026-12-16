import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildManifest, checkManifest, computeReleasePlan, normalizeNpmInfo, readNpmInfo, releaseTagFor, selectPath, selectPathOf } from './release-manifest.mjs';
import { REPO_ROOT, gitEnv } from './release-line-info.mjs';
import { TRIO, addChangeset, cleanup, commitAll, git, initRepo, makeWorkspace, tmpDir, write } from './release-test-fixture.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'release-manifest.mjs');

test('the installed @changesets/cli is the version the dist-tag rule was copied from', () => {
  const cli = JSON.parse(readFileSync(path.join(REPO_ROOT, 'node_modules/@changesets/cli/package.json'), 'utf8'));
  assert.equal(
    cli.version,
    '3.0.3',
    'releaseTagFor copies getReleaseTag and the only-pre test from @changesets/cli 3.0.3 (dist/getPublishPlan.mjs:599-603, 624): read them again against the new version before changing this number',
  );
});

// ---------------------------------------------------------------------------
// helpers

const trio = (version) => TRIO.map((name) => ({ name, version }));
const rel = (name, oldVersion, newVersion, type) => ({ name, oldVersion, newVersion, type });
const trioRel = (oldVersion, newVersion, type = 'minor') => TRIO.map((n) => rel(n, oldVersion, newVersion, type));
const npmMap = (map) => (name) => map[name] ?? null;
const published = (versions, latest) => ({ versions, 'dist-tags': { latest: latest ?? versions.at(-1) } });
const RC = { mode: 'pre', tag: 'rc' };

const verdict = (inputs) => {
  const manifest = buildManifest({ npmOf: () => null, tags: [], assumePublished: [], ...inputs });
  return checkManifest({ kind: inputs.kind, rcLine: inputs.rcLine, base: inputs.base ?? null, manifest }).map((v) => v.rule);
};

const lineV = (over) => ({
  path: 'V',
  kind: 'line',
  branch: 'dev-2.1',
  rcLine: 'dev-2.1',
  base: '2.1.0',
  preState: RC,
  trio: trio('2.0.0'),
  apiVersion: '2.0.0',
  releases: trioRel('2.0.0', '2.1.0-rc.0'),
  ...over,
});
const mainV = (over) => ({ path: 'V', kind: 'main', branch: 'main', rcLine: 'dev-2.1', preState: null, trio: trio('2.0.0'), apiVersion: '2.0.0', releases: [], ...over });

// ---------------------------------------------------------------------------

describe('M-0: selectPath', () => {
  const cs = (id, n = 1) => ({ id, releases: Array.from({ length: n }, (_, i) => ({ name: `p${i}`, type: 'patch' })) });
  test('the table', () => {
    assert.equal(selectPath({ changesets: [], preState: null }), 'P');
    assert.equal(selectPath({ changesets: [cs('a')], preState: null }), 'V');
    assert.equal(selectPath({ changesets: [cs('pre/a')], preState: RC }), 'P', 'pre mode does not count consumed changesets');
    assert.equal(selectPath({ changesets: [cs('pre/a')], preState: { mode: 'exit', tag: 'rc' } }), 'V', 'exit mode counts them');
    assert.equal(selectPath({ changesets: [cs('pre/a')], preState: null }), 'V', 'a leftover pre/ changeset without pre.json counts');
    assert.equal(selectPath({ changesets: [cs('a', 0)], preState: null }), 'none', 'only empty changesets: changesets/action does nothing');
    assert.equal(selectPath({ changesets: [cs('a', 0), cs('b')], preState: null }), 'V');
  });

  test('selectPathOf does not count README.md or AGENTS.md', async () => {
    const dir = tmpDir();
    try {
      initRepo(dir);
      makeWorkspace(dir);
      write(dir, '.changeset/AGENTS.md', '# agents\n');
      assert.equal(await selectPathOf(dir), 'P');
      write(dir, '.changeset/empty.md', '---\n---\n');
      assert.equal(await selectPathOf(dir), 'none');
      addChangeset(dir, 'real', { '@fx/plugin-b': 'patch' });
      assert.equal(await selectPathOf(dir), 'V');
    } finally {
      cleanup(dir);
    }
  });

  test('computeReleasePlan works in a checkout that has no local main branch', async () => {
    const dir = tmpDir();
    try {
      initRepo(dir, 'dev-2.1');
      makeWorkspace(dir, { trio: '2.0.0', pluginA: '1.0.0', pre: RC, rcLine: 'dev-2.1', branches: ['main', 'dev-2.1'] });
      addChangeset(dir, 'feature', { '@fx/api': 'minor' });
      commitAll(dir, 'feature');
      assert.throws(() => git(dir, 'rev-parse', '--verify', 'main'));
      const plan = await computeReleasePlan(dir);
      assert.deepEqual(plan.releases.map((r) => [r.name, r.newVersion]).sort(), TRIO.map((n) => [n, '2.1.0-rc.0']).sort());
    } finally {
      cleanup(dir);
    }
  });

  test('E5 for real: only a patch right after activation plans 2.0.1-rc.0, and M-V1 stops it; a minor plans 2.1.0-rc.0 (E3)', async () => {
    const dir = tmpDir();
    try {
      initRepo(dir, 'dev-2.1');
      makeWorkspace(dir, { trio: '2.0.0', pluginA: '1.0.0', pre: RC, rcLine: 'dev-2.1', branches: ['main', 'dev-2.1'] });
      const planned = async () => (await computeReleasePlan(dir)).releases.filter((r) => r.newVersion !== r.oldVersion);
      addChangeset(dir, 'small', { '@fx/api': 'patch' });
      const patchPlan = await planned();
      assert.deepEqual(patchPlan.map((r) => r.newVersion), ['2.0.1-rc.0', '2.0.1-rc.0', '2.0.1-rc.0']);
      const inputs = (releases) => ({ ...lineV({ releases: releases.map((r) => rel(r.name, r.oldVersion, r.newVersion, r.type)) }) });
      assert.ok(verdict(inputs(patchPlan)).includes('M-V1'));
      addChangeset(dir, 'feature', { '@fx/api': 'minor' });
      const minorPlan = await planned();
      assert.deepEqual(minorPlan.map((r) => r.newVersion), ['2.1.0-rc.0', '2.1.0-rc.0', '2.1.0-rc.0']);
      assert.deepEqual(verdict(inputs(minorPlan)), []);
    } finally {
      cleanup(dir);
    }
  });

  test('an invalid .changeset/config.json is an input error', async () => {
    const dir = tmpDir();
    try {
      initRepo(dir);
      makeWorkspace(dir);
      write(dir, '.changeset/config.json', { fixed: [['@fx/api']], linked: [['@fx/api']], changelog: false, access: 'public' });
      await assert.rejects(() => computeReleasePlan(dir), /config\.json is invalid/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('route V on the RC line (M-V1)', () => {
  test('the first plan after activation must make the trio base-rc.0', () => {
    assert.deepEqual(verdict(lineV()), []);
    assert.deepEqual(verdict(lineV({ releases: trioRel('2.0.0', '2.0.1-rc.0', 'patch') })), ['M-V1', 'M-V1', 'M-V1'], 'E5: only a patch on a fresh line');
    assert.deepEqual(verdict(lineV({ releases: trioRel('2.0.0', '3.0.0-rc.0', 'major') })), ['M-V1', 'M-V1', 'M-V1']);
    assert.deepEqual(verdict(lineV({ releases: [rel('@fx/plugin-b', '0.5.0', '0.5.1-rc.0', 'patch')] })), ['M-V1', 'M-V1', 'M-V1'], 'a first plan without the trio');
  });

  test('later plans keep the trio on base-rc.n and may be plugin-only', () => {
    const next = { trio: trio('2.1.0-rc.2'), apiVersion: '2.1.0-rc.2' };
    assert.deepEqual(verdict(lineV({ ...next, releases: trioRel('2.1.0-rc.2', '2.1.0-rc.3', 'patch') })), []);
    assert.deepEqual(verdict(lineV({ ...next, releases: [rel('@fx/plugin-b', '0.5.1', '0.5.2-rc.0', 'patch')] })), []);
    assert.deepEqual(verdict(lineV({ ...next, releases: trioRel('2.1.0-rc.2', '2.2.0-rc.0') })), ['M-V1', 'M-V1', 'M-V1']);
    assert.deepEqual(verdict(lineV({ ...next, releases: [rel('@fx/plugin-b', '0.5.1', '0.5.2', 'patch')] })), ['M-V1'], 'a stable version from the RC line');
  });

  test('versions already on npm or already tagged are refused', () => {
    const onNpm = verdict(lineV({ npmOf: npmMap({ '@fx/api': published(['2.0.0', '2.1.0-rc.0']) }), releases: [...trioRel('2.0.0', '2.1.0-rc.0')] }));
    assert.ok(onNpm.length >= 1 && onNpm.every((r) => r === 'M-V1'));
    const tagged = verdict(lineV({ tags: ['@fx/api@2.1.0-rc.0'] }));
    assert.deepEqual(tagged, ['M-V1']);
    const distTagged = verdict(lineV({ trio: trio('2.1.0-rc.1'), apiVersion: '2.1.0-rc.1', tags: ['@fx/web@2.1.0-rc.2'], releases: trioRel('2.1.0-rc.1', '2.1.0-rc.2', 'patch') }));
    assert.deepEqual(distTagged, ['M-V1']);
  });

  test('a line that went back to stable after publishing an RC is refused', () => {
    const rules = verdict(lineV({ tags: ['v2.1.0-rc.0'], releases: trioRel('2.0.1', '2.1.0-rc.0') }));
    assert.ok(rules.includes('M-V1'));
    const viaNpm = verdict(lineV({ npmOf: npmMap({ '@fx/api': published(['2.0.0', '2.1.0-rc.0']) }), releases: [rel('@fx/plugin-b', '0.5.0', '0.5.1-rc.0', 'patch')] }));
    assert.ok(viaNpm.includes('M-V1'));
  });

  test('releases that keep their version are listed but not checked', () => {
    const none = Array.from({ length: 17 }, (_, i) => rel(`@fx/dep-${i}`, '1.0.0', '1.0.0', 'none'));
    const plan = [...none, ...trioRel('2.1.0-rc.2', '2.1.0-rc.3', 'patch')];
    const manifest = buildManifest({ ...lineV({ trio: trio('2.1.0-rc.2'), apiVersion: '2.1.0-rc.2', releases: plan }), npmOf: () => null, tags: [] });
    assert.equal(manifest.releases.filter((r) => !r.public).length, 17);
    assert.deepEqual(checkManifest({ kind: 'line', rcLine: 'dev-2.1', base: '2.1.0', manifest }), []);
  });
});

describe('route V on main (M-V2 to M-V6)', () => {
  test('M-V2: after 2.0.0 main takes patch releases only', () => {
    const patch = mainV({ releases: [rel('@fx/plugin-b', '0.5.0', '0.5.1', 'patch'), ...trioRel('2.0.0', '2.0.1', 'patch')] });
    assert.deepEqual(verdict(patch), []);
    assert.ok(verdict(mainV({ releases: trioRel('2.0.0', '2.1.0', 'minor') })).includes('M-V2'));
    assert.ok(verdict(mainV({ releases: trioRel('2.0.0', '2.0.1-rc.0', 'patch') })).includes('M-V2'));
    assert.ok(verdict(mainV({ preState: RC })).includes('M-V2'));
  });

  test('a patch plan with 17 unchanged releases passes', () => {
    const none = Array.from({ length: 17 }, (_, i) => rel(`@fx/dep-${i}`, '1.0.0', '1.0.0', 'none'));
    assert.deepEqual(verdict(mainV({ releases: [...none, rel('@fx/plugin-a', '1.0.0', '1.0.1', 'patch'), ...trioRel('2.0.0', '2.0.1', 'patch')] })), []);
  });

  const exit = { preState: { mode: 'exit', tag: 'rc' } };
  test('M-V3: leaving pre mode makes every prerelease its own core', () => {
    const ok = [...trioRel('2.0.0-rc.36', '2.0.0', 'patch'), rel('@fx/plugin-a', '1.0.0-rc.3', '1.0.0', 'patch'), rel('@fx/plugin-c', '0.1.0-alpha.9', '0.1.0', 'patch')];
    const base = { ...exit, rcLine: 'dev-2.1', trio: trio('2.0.0-rc.36'), apiVersion: '2.0.0-rc.36' };
    assert.deepEqual(verdict(mainV({ ...base, releases: ok })), []);
    assert.deepEqual(verdict(mainV({ ...base, releases: [...trioRel('2.0.0-rc.36', '2.0.0', 'patch'), rel('@fx/plugin-c', '0.1.0-alpha.9', '1.0.0', 'major')] })), ['M-V3']);
    assert.deepEqual(verdict(mainV({ ...base, releases: [...trioRel('2.0.0-rc.36', '2.0.0', 'patch'), rel('@fx/plugin-a', '1.0.0-rc.3', '1.0.0-rc.4', 'patch')] })), ['M-V3']);
    const v = mainV({ ...exit, trio: trio('2.1.0-rc.5'), apiVersion: '2.1.0-rc.5', releases: trioRel('2.1.0-rc.5', '2.1.0', 'patch'), ancestor: { line: 'dev-2.1', exists: true, isAncestor: true } });
    assert.deepEqual(verdict(v), []);
  });

  test('M-V4: a newer RC on npm, or a line that is not merged, stops the exit', () => {
    const v = mainV({ ...exit, trio: trio('2.1.0-rc.5'), apiVersion: '2.1.0-rc.5', releases: trioRel('2.1.0-rc.5', '2.1.0', 'patch'), ancestor: { line: 'dev-2.1', exists: true, isAncestor: true } });
    assert.deepEqual(verdict({ ...v, npmOf: npmMap({ '@fx/api': published(['2.1.0-rc.5', '2.1.0-rc.6']) }) }), ['M-V4']);
    assert.deepEqual(verdict({ ...v, npmOf: npmMap({ '@fx/api': published(['2.1.0-rc.4', '2.1.0-rc.5']) }) }), []);
    assert.deepEqual(verdict({ ...v, ancestor: { line: 'dev-2.1', exists: true, isAncestor: false } }), ['M-V4']);
    assert.deepEqual(verdict({ ...v, ancestor: { line: 'dev-2.1', exists: false, isAncestor: false } }), ['M-V4']);
    assert.deepEqual(verdict({ ...v, ancestor: null }), [], 'a core whose line is not known has nothing to check');
  });

  test('M-V5: while main is in pre mode (RC_LINE empty) only the pre tag is checked', () => {
    const v = { preState: RC, rcLine: '', trio: trio('2.0.0-rc.36'), apiVersion: '2.0.0-rc.36' };
    assert.deepEqual(verdict(mainV({ ...v, releases: trioRel('2.0.0-rc.36', '2.0.0-rc.37', 'patch') })), []);
    assert.deepEqual(verdict(mainV({ ...v, releases: trioRel('2.0.0-rc.36', '2.0.0', 'patch') })), ['M-V5', 'M-V5', 'M-V5']);
  });

  test('M-V6: a version that npm or a git tag already has is refused, on main too', () => {
    const rls = [rel('@fx/plugin-b', '0.5.0', '0.5.1', 'patch'), ...trioRel('2.0.0', '2.0.1', 'patch')];
    assert.deepEqual(verdict(mainV({ releases: rls, npmOf: npmMap({ '@fx/plugin-b': published(['0.5.0', '0.5.1']) }) })), ['M-V6']);
    assert.deepEqual(verdict(mainV({ releases: rls, tags: ['@fx/api@2.0.1'] })), ['M-V6']);
  });

  test('the "none" route has nothing to check', () => {
    assert.deepEqual(verdict({ path: 'none', kind: 'main', branch: 'main', rcLine: '', preState: RC, trio: trio('2.0.0-rc.36'), apiVersion: '2.0.0-rc.36' }), []);
  });
});

describe('route P (M-P1 to M-P5)', () => {
  const entry = (name, version, tag) => ({ kind: 'publish', name, version, access: 'public', tag });
  const stableNpm = (names, version = '2.0.0') => Object.fromEntries(names.map((n) => [n, published([version])]));
  const lineP = (over) => ({
    path: 'P',
    kind: 'line',
    branch: 'dev-2.1',
    rcLine: 'dev-2.1',
    base: '2.1.0',
    preState: RC,
    trio: trio('2.1.0-rc.0'),
    apiVersion: '2.1.0-rc.0',
    tags: ['v2.0.0', 'v2.0.0-rc.36'],
    npmOf: npmMap(stableNpm([...TRIO, '@fx/plugin-b'])),
    publishPlan: [...TRIO.map((n) => entry(n, '2.1.0-rc.0', 'rc')), entry('@fx/plugin-b', '0.5.1-rc.0', 'rc')],
    ...over,
  });
  const mainP = (over) => ({
    path: 'P',
    kind: 'main',
    branch: 'main',
    rcLine: 'dev-2.1',
    preState: null,
    trio: trio('2.0.1'),
    apiVersion: '2.0.1',
    tags: ['v2.0.0'],
    npmOf: npmMap(stableNpm(TRIO)),
    publishPlan: TRIO.map((n) => entry(n, '2.0.1', 'latest')),
    ...over,
  });

  test('an empty publish plan passes', () => {
    assert.deepEqual(verdict(lineP({ publishPlan: [] })), []);
  });

  test('M-P1: changesets and the copied rule must agree on the dist-tag', () => {
    assert.deepEqual(verdict(lineP()), []);
    assert.deepEqual(verdict(lineP({ publishPlan: [entry('@fx/plugin-b', '0.5.1-rc.0', 'latest'), ...TRIO.map((n) => entry(n, '2.1.0-rc.0', 'rc'))] })).includes('M-P1'), true);
  });

  test('M-P2: tags that already exist are refused', () => {
    assert.deepEqual(verdict(lineP({ tags: ['v2.1.0-rc.0'] })), [], 'the counter moves on, so an existing prerelease dist tag is not reused');
    assert.deepEqual(verdict(lineP({ tags: ['@fx/api@2.1.0-rc.0'] })), ['M-P2']);
    assert.ok(verdict(mainP({ tags: ['v2.0.0', 'v2.0.1'] })).includes('M-P2'), 'a stable distribution tag is its own version and is never reused');
  });

  test('M-P3: the RC line publishes rc versions under rc only', () => {
    assert.deepEqual(verdict(lineP({ publishPlan: [entry('@fx/plugin-b', '0.5.1-rc.0', 'rc'), ...TRIO.map((n) => entry(n, '2.0.4-rc.0', 'rc'))], apiVersion: '2.0.4-rc.0', trio: trio('2.0.4-rc.0') })).includes('M-P3'), true);
    assert.ok(verdict(lineP({ publishPlan: [entry('@fx/plugin-b', '0.5.1', 'latest')] })).includes('M-P3'));
  });

  test('M-P3: a package with no stable version may land on latest and is reported', () => {
    const npm = { ...stableNpm(TRIO), '@fx/plugin-new': published(['0.1.0-rc.0'], '0.1.0-rc.0') };
    const inputs = lineP({ npmOf: npmMap(npm), publishPlan: [...TRIO.map((n) => entry(n, '2.1.0-rc.0', 'rc')), entry('@fx/plugin-new', '0.1.0-rc.1', 'latest')] });
    assert.deepEqual(verdict(inputs), []);
    const manifest = buildManifest({ ...inputs, assumePublished: [] });
    assert.deepEqual(manifest.noStablePackages, ['@fx/plugin-new']);
    assert.match(manifest.notes.join(' '), /no stable version on npm/);
  });

  test('the no-stable note names only prereleases going to latest, not the first stable release', () => {
    const npm = Object.fromEntries(TRIO.map((n) => [n, published(['2.0.0-rc.36'], '2.0.0-rc.35')]));
    const manifest = buildManifest(mainP({ npmOf: npmMap(npm), tags: [] }));
    assert.deepEqual(verdict(mainP({ npmOf: npmMap(npm), tags: [] })), []);
    assert.deepEqual(manifest.noStablePackages, []);
    assert.deepEqual(manifest.notes, []);
  });

  test('M-P3: the Docker tags of an RC are the version and rc, never latest', () => {
    const manifest = buildManifest(lineP());
    assert.deepEqual(manifest.dist.docker, [
      'crowi/crowi:2.1.0-rc.0',
      'crowi/crowi:rc',
      'crowi/crowi:2.1.0-rc.0-slim',
      'crowi/crowi:rc-slim',
      'crowi/crowi-web:2.1.0-rc.0',
      'crowi/crowi-web:rc',
    ]);
    assert.deepEqual(manifest.dist.releaseFlags, ['--prerelease', '--latest=false']);
    assert.equal(manifest.dist.version, 'v2.1.0-rc.0');
  });

  test('M-P4: main after 2.0.0 publishes stable versions to latest under v<api version>', () => {
    assert.deepEqual(verdict(mainP()), []);
    const manifest = buildManifest(mainP());
    assert.deepEqual(manifest.dist.releaseFlags, ['--latest']);
    assert.ok(manifest.dist.docker.includes('crowi/crowi:latest'));
    assert.ok(verdict(mainP({ publishPlan: TRIO.map((n) => entry(n, '2.0.1-rc.0', 'rc')), apiVersion: '2.0.1-rc.0' })).includes('M-P4'));
    assert.ok(verdict(mainP({ tags: ['v2.0.0', 'v2.0.3'] })).includes('M-P4'), 'lower than an existing stable distribution tag');
  });

  test('M-P5: while RC_LINE is empty only the pre tag is checked', () => {
    const inputs = mainP({
      rcLine: '',
      preState: RC,
      trio: trio('2.0.0-rc.37'),
      apiVersion: '2.0.0-rc.37',
      tags: ['v2.0.0-rc.0'],
      npmOf: npmMap(Object.fromEntries(TRIO.map((n) => [n, { versions: ['2.0.0-rc.36'], 'dist-tags': { rc: '2.0.0-rc.36' } }]))),
      publishPlan: TRIO.map((n) => entry(n, '2.0.0-rc.37', 'rc')),
    });
    assert.deepEqual(verdict(inputs), []);
    assert.ok(verdict({ ...inputs, publishPlan: TRIO.map((n) => entry(n, '2.0.0', 'rc')) }).includes('M-P5'));
  });

  test('--assume-published drops versions from the plan and moves the rule dist-tag but not the comparison with changesets', () => {
    const inputs = lineP({
      publishPlan: [...TRIO.map((n) => entry(n, '2.1.0-rc.0', 'rc')), entry('@fx/plugin-b', '0.5.1-rc.1', 'rc')],
      assumePublished: ['@fx/api@2.1.0-rc.0'],
    });
    const manifest = buildManifest(inputs);
    assert.deepEqual(manifest.packages.map((p) => p.name).sort(), ['@fx/api-contract', '@fx/plugin-b', '@fx/web']);
    assert.deepEqual(checkManifest({ kind: 'line', rcLine: 'dev-2.1', base: '2.1.0', manifest }), []);
  });
});

describe('releaseTagFor (the copy of getReleaseTag)', () => {
  const rc = { mode: 'pre', tag: 'rc' };
  test('the table', () => {
    assert.equal(releaseTagFor({ preState: rc, npmInfo: published(['2.0.0']) }), 'rc', 'a package with a stable version goes to the pre tag');
    assert.equal(releaseTagFor({ preState: { mode: 'exit', tag: 'rc' }, npmInfo: published(['2.0.0']) }), 'rc', 'exit mode is still pre.json');
    assert.equal(releaseTagFor({ preState: rc, npmInfo: published(['2.1.0-rc.0', '2.1.0-rc.1']) }), 'latest', 'only prereleases of the pre tag and a latest dist-tag: only-pre');
    assert.equal(releaseTagFor({ preState: rc, npmInfo: { versions: ['2.1.0-rc.0'], 'dist-tags': {} } }), 'rc', 'no latest dist-tag');
    assert.equal(releaseTagFor({ preState: rc, npmInfo: published(['1.0.0-alpha.1']) }), 'rc', 'a different pre tag is not only-pre');
    assert.equal(releaseTagFor({ preState: rc, npmInfo: null }), 'rc', 'unpublished');
    assert.equal(releaseTagFor({ preState: null, npmInfo: published(['2.0.0']) }), 'latest');
    assert.equal(releaseTagFor({ preState: null, npmInfo: null }), 'latest');
  });

  test('npm info with a single version arrives as a string', () => {
    assert.deepEqual(normalizeNpmInfo('x', JSON.stringify({ versions: '1.0.0', 'dist-tags': { latest: '1.0.0' } })), { versions: ['1.0.0'], 'dist-tags': { latest: '1.0.0' } });
    assert.equal(normalizeNpmInfo('x', JSON.stringify({ error: { code: 'E404' } })), null);
    assert.throws(() => normalizeNpmInfo('x', 'not json'));
  });

  test('a published package with no latest dist-tag is read from the registry, not treated as broken or unpublished', () => {
    const noLatest = { state: 'ok', tags: { bootstrap: '0.0.0-bootstrap.0' }, versions: { '0.0.0-bootstrap.0': { deprecated: null } } };
    const calls = [];
    const registry = (name) => {
      calls.push(name);
      return noLatest;
    };
    const expected = { versions: ['0.0.0-bootstrap.0'], 'dist-tags': { bootstrap: '0.0.0-bootstrap.0' } };
    // pnpm info prints nothing (exit 0) when the default `latest` tag resolves to no version.
    assert.deepEqual(readNpmInfo('thumbzone', { info: () => ({ ok: true, text: '' }), registry }), expected);
    // ... or answers E404 for the missing `latest`, though the package exists.
    assert.deepEqual(readNpmInfo('thumbzone', { info: () => ({ ok: false, text: 'npm error code E404' }), registry }), expected);
    assert.deepEqual(calls, ['thumbzone', 'thumbzone']);
    assert.equal(readNpmInfo('nope', { info: () => ({ ok: false, text: 'npm error code E404' }), registry: () => ({ state: 'missing' }) }), null, 'the registry confirms it is unpublished');
    assert.throws(() => readNpmInfo('x', { info: () => ({ ok: true, text: '' }), registry: () => ({ state: 'error', error: 'HTTP 503' }) }), /HTTP 503/);
    assert.deepEqual(readNpmInfo('x', { info: () => ({ ok: true, text: JSON.stringify({ versions: ['1.0.0'], 'dist-tags': { latest: '1.0.0' } }) }), registry: () => assert.fail('the registry is only a fallback') }), { versions: ['1.0.0'], 'dist-tags': { latest: '1.0.0' } });
  });
});

describe('CLI', () => {
  const setup = ({ rcLine, branch, pre, trioVersion, branches }) => {
    const dir = tmpDir('manifest-');
    initRepo(dir, branch);
    makeWorkspace(dir, { trio: trioVersion, pluginA: '1.0.0', pre, rcLine, branches });
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    return dir;
  };
  const run = (dir, args) => spawnSync('node', [SCRIPT, '--root', dir, ...args], { cwd: dir, env: gitEnv(), encoding: 'utf8' });
  const releasePlan = (releases) => ({ changesets: [{ id: 'x', releases: releases.map((r) => ({ name: r.name, type: r.type })) }], releases });

  test('prints the manifest as JSON, writes the same JSON to --out and appends a summary table', () => {
    const dir = setup({ rcLine: 'dev-2.1', branch: 'dev-2.1', pre: RC, trioVersion: '2.0.0', branches: ['main', 'dev-2.1'] });
    try {
      write(dir, 'plan.json', releasePlan(trioRel('2.0.0', '2.1.0-rc.0')));
      const summary = path.join(dir, 'summary.md');
      const r = run(dir, ['--kind', 'line', '--branch', 'main', '--rc-line', 'dev-2.1', '--rc-line-from', 'origin/main', '--release-plan-json', path.join(dir, 'plan.json'), '--summary', summary]);
      assert.equal(r.status, 1, 'the branch name main is not the line: M-1 stops it');
      const out = path.join(dir, 'manifest.json');
      const ok = run(dir, ['--kind', 'line', '--branch', 'dev-2.1', '--rc-line', 'dev-2.1', '--rc-line-from', 'origin/main', '--release-plan-json', path.join(dir, 'plan.json'), '--summary', summary, '--out', out]);
      assert.equal(ok.status, 0, ok.stderr);
      const manifest = JSON.parse(ok.stdout);
      assert.equal(readFileSync(out, 'utf8'), ok.stdout);
      assert.equal(manifest.path, 'V');
      assert.deepEqual(manifest.violations, []);
      assert.match(readFileSync(summary, 'utf8'), /\| @fx\/api \| 2\.0\.0 \| 2\.1\.0-rc\.0 \| minor \|/);
    } finally {
      cleanup(dir);
    }
  });

  test('M-1: a gate output that disagrees with origin/main stops the run', () => {
    const dir = setup({ rcLine: 'dev-2.1', branch: 'dev-2.1', pre: RC, trioVersion: '2.0.0', branches: ['main', 'dev-2.1'] });
    try {
      write(dir, 'plan.json', releasePlan(trioRel('2.0.0', '2.1.0-rc.0')));
      const args = ['--branch', 'dev-2.1', '--rc-line-from', 'origin/main', '--release-plan-json', path.join(dir, 'plan.json')];
      assert.equal(run(dir, ['--kind', 'line', '--rc-line', 'dev-2.2', ...args]).status, 1);
      assert.equal(run(dir, ['--kind', 'main', '--rc-line', 'dev-2.1', ...args]).status, 1);
    } finally {
      cleanup(dir);
    }
  });

  test('a violation exits 1 with the rule id; a broken npm fixture exits 2', () => {
    const dir = setup({ rcLine: 'dev-2.1', branch: 'dev-2.1', pre: RC, trioVersion: '2.0.0', branches: ['main', 'dev-2.1'] });
    try {
      const common = ['--kind', 'line', '--branch', 'dev-2.1', '--rc-line', 'dev-2.1', '--rc-line-from', 'origin/main'];
      write(dir, 'bad-plan.json', releasePlan(trioRel('2.0.0', '2.0.1-rc.0', 'patch')));
      const bad = run(dir, [...common, '--release-plan-json', path.join(dir, 'bad-plan.json')]);
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /^M-V1 /m);
      write(dir, 'plan.json', releasePlan(trioRel('2.0.0', '2.1.0-rc.0')));
      write(dir, 'npm.json', '{ not json');
      assert.equal(run(dir, [...common, '--release-plan-json', path.join(dir, 'plan.json'), '--npm-json', path.join(dir, 'npm.json')]).status, 2);
      assert.equal(run(dir, [...common, '--release-plan-json', path.join(dir, 'missing.json')]).status, 2);
    } finally {
      cleanup(dir);
    }
  });

  test('route P: the publish plan and npm fixture are read, and a drift in the dist-tag is M-P1', () => {
    const dir = setup({ rcLine: 'dev-2.1', branch: 'dev-2.1', pre: RC, trioVersion: '2.1.0-rc.0', branches: ['main', 'dev-2.1'] });
    try {
      const common = ['--kind', 'line', '--branch', 'dev-2.1', '--rc-line', 'dev-2.1', '--rc-line-from', 'origin/main', '--publish-plan-json', path.join(dir, 'pp.json'), '--npm-json', path.join(dir, 'npm.json')];
      write(dir, 'npm.json', Object.fromEntries(TRIO.map((n) => [n, published(['2.0.0'])])));
      write(dir, 'pp.json', { version: 1, plan: [TRIO.map((name) => ({ kind: 'publish', name, version: '2.1.0-rc.0', access: 'public', tag: 'rc' }))] });
      const ok = run(dir, common);
      assert.equal(ok.status, 0, ok.stderr);
      assert.equal(JSON.parse(ok.stdout).dist.version, 'v2.1.0-rc.0');
      write(dir, 'pp.json', { version: 1, plan: [TRIO.map((name) => ({ kind: 'publish', name, version: '2.1.0-rc.0', access: 'public', tag: 'latest' }))] });
      const bad = run(dir, common);
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /^M-P1 /m);
    } finally {
      cleanup(dir);
    }
  });

  test('only empty changesets: nothing is listed and the run exits 0', () => {
    const dir = setup({ rcLine: 'dev-2.1', branch: 'dev-2.1', pre: RC, trioVersion: '2.0.0', branches: ['main', 'dev-2.1'] });
    try {
      write(dir, '.changeset/empty.md', '---\n---\n');
      const r = run(dir, ['--kind', 'line', '--branch', 'dev-2.1', '--rc-line', 'dev-2.1', '--rc-line-from', 'origin/main']);
      assert.equal(r.status, 0, r.stderr);
      const manifest = JSON.parse(r.stdout);
      assert.equal(manifest.path, 'none');
      assert.equal(manifest.releases, undefined);
      assert.match(r.stderr, /releases nothing/);
    } finally {
      cleanup(dir);
    }
  });
});
