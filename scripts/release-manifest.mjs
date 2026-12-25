#!/usr/bin/env node
// The manifest of everything a release run is about to put out, checked against
// the release rules (rule M of feature-release-from-line) BEFORE anything leaves
// the machine. It runs in `release.yml` after install and before the bot App
// token and `changesets/action`, so a wrong version, dist-tag, git tag, GitHub
// Release flag or Docker tag stops the run while nothing has been published yet.
// npm versions can never be reused and tags/Releases are seen by users, so the
// only cheap place to be wrong is here.
//
//   node scripts/release-manifest.mjs --kind <main|line> --branch <branch> \
//     --rc-line <gate output> --rc-line-from <ref> [--root <dir>] \
//     [--release-plan-json <file>] [--publish-plan-json <file>] [--npm-json <file>] \
//     [--assume-published <name@version,...>] [--summary <file>] [--out <file>]
//
// The manifest JSON goes to stdout; --out also writes it to a file, for the steps
// after publish (a pipe through tee would hide this script's exit code).
//
// Exit 0: nothing to check or all rules hold, 1: a rule is violated,
// 2: bad usage, unreadable input or an npm failure (closed: nothing is released).
//
// The route is chosen like `changesets/action` chooses (M-0):
//   P: no changeset is waiting, so this run may publish        -> publish plan
//   V: a changeset with a release is waiting, so it opens a Version PR -> release plan
//   none: only empty changesets wait, and the action does nothing

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { branchKind } from './check-release-line-state.mjs';
import { nextDistVersion } from './compute-dist-version.mjs';
import { REPO_ROOT, compareVersions, coreString, git, gitEnv, isLine, knownLines, lineBase, parseArgs, parseVersion, readPreState, readRcLineFromRef, trioNames, workspacePackages } from './release-line-info.mjs';
import { tagsFor } from './release-tags.mjs';

/** Bad input or an unreadable external state: exit 2, the run is stopped. */
export class ManifestInputError extends Error {}

// The product package of the fixed trio (`@crowi/api`); found by shape so fixtures can use their own names.
const apiNameOf = (trioNamesList) => trioNamesList.find((n) => /\/api$/.test(n)) ?? trioNamesList[0];
const DOCKER_IMAGES = [
  { image: 'crowi/crowi', variant: 'full' },
  { image: 'crowi/crowi', variant: 'slim' },
  { image: 'crowi/crowi-web', variant: 'full' },
];

// ---------------------------------------------------------------------------
// M-0: which route this run takes

/**
 * `changesets/action` (src/index.ts, commit 8e7ff653316c02f4d48119ea3c54515d9625d65a)
 * counts changesets and, when all of them are empty, logs "All changesets are
 * empty. Not creating PR" and does nothing. It excludes `pre/` changesets only
 * while pre.json is in `pre` mode. So: nothing counted -> P, something counted
 * with a release in it -> V, only empty changesets -> 'none'.
 */
export const selectPath = ({ changesets, preState }) => {
  const counted = changesets.filter((c) => !(preState?.mode === 'pre' && c.id.startsWith('pre/')));
  if (counted.length === 0) return 'P';
  return counted.some((c) => (c.releases ?? []).length > 0) ? 'V' : 'none';
};

// ---------------------------------------------------------------------------
// changesets, resolved from the package that owns them (no dependency of the repo root)

const loadChangesets = async (root) => {
  let cliRequire;
  for (const base of [root, REPO_ROOT]) {
    try {
      const rootRequire = createRequire(path.join(base, 'package.json'));
      cliRequire = createRequire(rootRequire.resolve('@changesets/cli/package.json'));
      break;
    } catch {
      // try the next base
    }
  }
  if (!cliRequire) throw new ManifestInputError('@changesets/cli is not installed; run pnpm install first');
  const load = (name) => import(pathToFileURL(cliRequire.resolve(name)).href);
  const [{ getPackages }, { readConfig }, { readPreState: readPre }, { readChangesets }, { assembleReleasePlan }] = await Promise.all(
    ['@manypkg/get-packages', '@changesets/config', '@changesets/pre', '@changesets/read', '@changesets/assemble-release-plan'].map(load),
  );
  return { getPackages, readConfig, readPre, readChangesets, assembleReleasePlan };
};

/** The changesets of `root` as `@changesets/read` returns them (`pre/` ones included). */
export const readChangesetsOf = async (root) => (await loadChangesets(root)).readChangesets(root);

/** M-0 for a checkout. */
export const selectPathOf = async (root) => selectPath({ changesets: await readChangesetsOf(root), preState: readPreState(root) });

/**
 * M-V0: the release plan, built with the same functions `changeset status`
 * calls (status.mjs:15-21) but without `status`, which needs a local `main`
 * branch that the checkout of an RC line does not have.
 */
export const computeReleasePlan = async (root) => {
  const { getPackages, readConfig, readPre, readChangesets, assembleReleasePlan } = await loadChangesets(root);
  const packages = await getPackages(root);
  const { config, errors } = await readConfig(packages.rootDir, packages);
  if (Array.isArray(errors) && errors.length > 0) throw new ManifestInputError(`.changeset/config.json is invalid: ${errors.join('; ')}`);
  const preState = await readPre(packages.rootDir);
  const changesets = await readChangesets(packages.rootDir);
  return assembleReleasePlan(changesets, packages, config, preState);
};

// ---------------------------------------------------------------------------
// npm

const runPnpmInfo = (name, cwd) => {
  try {
    return { ok: true, text: execFileSync('pnpm', ['info', name, '--json'], { cwd, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }) };
  } catch (err) {
    return { ok: false, text: `${err.stdout ?? ''}${err.stderr ?? ''}`, message: err.message };
  }
};

const NPM_DIST_TAGS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'npm-dist-tags.mjs');

/** npm-dist-tags.mjs's registry read, run to completion in a child so this reader stays synchronous. */
const readRegistrySync = (name) => {
  const script = `const { realRegistry, CALL_MS } = await import(${JSON.stringify(pathToFileURL(NPM_DIST_TAGS).href)}); process.stdout.write(JSON.stringify(await realRegistry(process.argv[1], CALL_MS)));`;
  try {
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }));
  } catch (err) {
    return { state: 'error', error: err.message };
  }
};

/**
 * `pnpm info <name> --json` as `{ versions: string[], 'dist-tags': {} }`, or null when the package is unpublished.
 * `pnpm info` resolves the `latest` dist-tag, so a published package without one (a first release that only
 * went out under `rc` or `bootstrap`) comes back empty or as E404. Both are re-read from the registry, which
 * lists every version and dist-tag whether or not `latest` exists.
 */
export const readNpmInfo = (name, { cwd = REPO_ROOT, info = runPnpmInfo, registry = readRegistrySync } = {}) => {
  const res = info(name, cwd);
  if (res.ok && res.text.trim() !== '') return normalizeNpmInfo(name, res.text);
  if (!res.ok && !/E404|404 Not Found|is not in this registry/.test(res.text)) {
    throw new ManifestInputError(`pnpm info ${name} failed: ${res.text.trim().slice(0, 300) || res.message}`);
  }
  const doc = registry(name);
  if (doc.state === 'missing') return null;
  if (doc.state !== 'ok') throw new ManifestInputError(`the npm registry could not be read for ${name}: ${doc.error}`);
  return { versions: Object.keys(doc.versions), 'dist-tags': doc.tags };
};

export const normalizeNpmInfo = (name, text) => {
  let info;
  try {
    info = JSON.parse(text);
  } catch {
    throw new ManifestInputError(`pnpm info ${name} returned something that is not JSON`);
  }
  if (info && typeof info === 'object' && info.error) {
    if (/E404/.test(String(info.error.code ?? ''))) return null;
    throw new ManifestInputError(`pnpm info ${name} reported an error: ${info.error.summary ?? info.error.code}`);
  }
  if (!info || typeof info !== 'object') throw new ManifestInputError(`pnpm info ${name} returned an unexpected shape`);
  const versions = Array.isArray(info.versions) ? info.versions : typeof info.versions === 'string' ? [info.versions] : [];
  return { versions, 'dist-tags': info['dist-tags'] ?? {} };
};

/** Reads a `{ "<name>": { versions, "dist-tags" } | null }` fixture; a name that is absent is unpublished. */
export const npmFixtureReader = (file) => {
  let map;
  try {
    map = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ManifestInputError(`cannot read the npm fixture ${file}: ${err.message}`);
  }
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new ManifestInputError(`the npm fixture ${file} must be an object keyed by package name`);
  return (name) => {
    const info = map[name];
    if (info === undefined || info === null) return null;
    return { versions: Array.isArray(info.versions) ? info.versions : [], 'dist-tags': info['dist-tags'] ?? {} };
  };
};

/**
 * M-P1's copy of `getReleaseTag` + the `only-pre` test of `getUnpublishedPackages`
 * in @changesets/cli 3.0.3, `dist/getPublishPlan.mjs:599-603` and `:624`:
 * a package published under the pre tag only (and holding a `latest` dist-tag) is
 * `only-pre` and goes to `latest`; otherwise with a pre.json (any mode) the pre
 * tag; without one `latest`. release-manifest.test.mjs pins the cli version so a
 * change upstream is read again before this copy is trusted.
 */
export const releaseTagFor = ({ preState, npmInfo }) => {
  let onlyPre = false;
  if (npmInfo && preState != null && npmInfo['dist-tags']?.latest) {
    onlyPre = npmInfo.versions.every((v) => parseVersion(v)?.pre[0] === preState.tag);
  }
  if (preState != null && !onlyPre) return preState.tag;
  return 'latest';
};

const withAssumed = (npmInfo, assumed) => {
  if (assumed.length === 0) return npmInfo;
  return { versions: [...(npmInfo?.versions ?? []), ...assumed], 'dist-tags': npmInfo?.['dist-tags'] ?? {} };
};

// ---------------------------------------------------------------------------
// building the manifest (facts, no judgement)

const isPublic = (r) => r.newVersion !== r.oldVersion;
const firstPre = (version) => parseVersion(version)?.pre[0];
const hasPre = (version) => (parseVersion(version)?.pre.length ?? 0) > 0;
const hasNoStable = (info) => !info || info.versions.every((v) => hasPre(v));

/**
 * Pure: turns the gathered inputs into the manifest.
 * inputs: { path, kind, branch, rcLine, base, preState, trio: [{ name, version }], apiVersion, tags: string[],
 *   npmOf(name), releases (V), ancestor (V, main exit), publishPlan (P), assumePublished: string[] }
 */
export const buildManifest = (inputs) => {
  const { path: route, kind, branch, rcLine, base = null, preState, trio, apiVersion, tags, npmOf, assumePublished = [] } = inputs;
  const tagSet = new Set(tags);
  const apiName = apiNameOf(trio.map((t) => t.name));
  const manifest = { schema: 1, path: route, kind, branch, rcLine, base, preState, trio, apiVersion, notes: [] };
  if (route === 'none') {
    manifest.notes.push('This run releases nothing: only empty changesets are waiting, so changesets/action does nothing.');
    return manifest;
  }

  if (route === 'V') {
    manifest.releases = inputs.releases.map((r) => {
      const pub = isPublic(r);
      const info = pub ? npmOf(r.name) : null;
      return {
        name: r.name,
        type: r.type,
        oldVersion: r.oldVersion,
        newVersion: r.newVersion,
        public: pub,
        onNpm: pub && info !== null && info.versions.includes(r.newVersion),
        gitTagExists: pub && tagSet.has(`${r.name}@${r.newVersion}`),
      };
    });
    manifest.rcPublished = base
      ? tags.some((t) => t.startsWith(`v${base}-rc.`)) || (npmOf(apiName)?.versions ?? []).some((v) => v.startsWith(`${base}-rc.`))
      : false;
    manifest.exitNpmRc = [];
    manifest.ancestor = inputs.ancestor ?? null;
    const api = manifest.releases.find((r) => r.name === apiName)?.oldVersion ?? apiVersion;
    manifest.apiCurrent = api;
    if (kind === 'main' && preState?.mode === 'exit') {
      const parsed = parseVersion(api);
      if (parsed && parsed.pre[0] === 'rc' && typeof parsed.pre[1] === 'number') {
        const core = coreString(parsed);
        manifest.exitNpmRc = (npmOf(apiName)?.versions ?? []).filter((v) => {
          const p = parseVersion(v);
          return p && coreString(p) === core && p.pre[0] === 'rc' && typeof p.pre[1] === 'number' && p.pre[1] > parsed.pre[1];
        });
      }
    }
    return manifest;
  }

  // route P
  const assumed = new Set(assumePublished);
  const entries = inputs.publishPlan.filter((e) => e.kind === 'publish' && !assumed.has(`${e.name}@${e.version}`));
  manifest.packages = entries.map((e) => {
    const info = npmOf(e.name);
    const assumedVersions = assumePublished.filter((a) => a.startsWith(`${e.name}@`)).map((a) => a.slice(e.name.length + 1));
    return {
      name: e.name,
      version: e.version,
      tag: e.tag,
      mirrorTag: releaseTagFor({ preState, npmInfo: info }),
      expectedTag: releaseTagFor({ preState, npmInfo: withAssumed(info, assumedVersions) }),
      noStableOnNpm: hasNoStable(withAssumed(info, assumedVersions)),
      gitTag: `${e.name}@${e.version}`,
      gitTagExists: tagSet.has(`${e.name}@${e.version}`),
      githubReleasePrerelease: e.version.includes('-'),
    };
  });
  manifest.empty = manifest.packages.length === 0;
  if (!manifest.empty) {
    const { distVersion, conflict } = nextDistVersion(apiVersion, tags);
    manifest.dist = {
      version: distVersion,
      gitTag: distVersion,
      gitTagExists: conflict || tagSet.has(distVersion),
      prerelease: hasPre(apiVersion),
      releaseFlags: hasPre(apiVersion) ? ['--prerelease', '--latest=false'] : ['--latest'],
      higherThanEveryStable: hasPre(apiVersion)
        ? null
        : tags.map((t) => parseVersion(t)).filter((p) => p && p.pre.length === 0).every((p) => compareVersions(parseVersion(distVersion), p) > 0),
      docker: DOCKER_IMAGES.flatMap(({ image, variant }) => tagsFor(distVersion, variant, [...tags, distVersion]).map((t) => `${image}:${t}`)),
    };
    manifest.noStablePackages = manifest.packages.filter((p) => p.noStableOnNpm && p.tag === 'latest' && hasPre(p.version)).map((p) => p.name);
    if (manifest.noStablePackages.length) {
      manifest.notes.push(`Packages with no stable version on npm (a latest dist-tag on a prerelease cannot be avoided for them): ${manifest.noStablePackages.join(', ')}`);
    }
  }
  return manifest;
};

// ---------------------------------------------------------------------------
// the rules

const dockerMovingTags = (docker) => [...new Set(docker.map((ref) => ref.split(':')[1].replace(/-slim$/, '')))];

/** Returns violations `{ rule, message }` for M-V* (path V) and M-P* (path P). kind/rcLine/base come from the caller. */
export const checkManifest = ({ kind, rcLine, base, manifest }) => {
  const out = [];
  const add = (rule, message) => out.push({ rule, message });
  if (manifest.path === 'none') return out;
  const preState = manifest.preState;

  if (manifest.path === 'V') {
    const pub = manifest.releases.filter((r) => r.public);
    const trioSet = new Set(manifest.trio.map((t) => t.name));

    if (kind === 'line') {
      for (const r of pub) {
        if (firstPre(r.newVersion) !== 'rc') add('M-V1', `${r.name} would go ${r.oldVersion} -> ${r.newVersion}, which is not an rc version; the RC line publishes ${base}-rc.<n> only`);
        if (r.onNpm) add('M-V1', `${r.name}@${r.newVersion} is already on npm and a version can never be reused`);
        if (r.gitTagExists) add('M-V1', `the git tag ${r.name}@${r.newVersion} already exists`);
      }
      const trioVersion = manifest.trio[0]?.version;
      const isRcNow = (v) => v !== undefined && v.startsWith(`${base}-rc.`);
      if (manifest.rcPublished && !manifest.trio.every((t) => isRcNow(t.version))) {
        add('M-V1', `a ${base}-rc.* version was already published but the fixed trio is at ${trioVersion}; a line that went back to a stable version would recreate ${base}-rc.0`);
      }
      const trioReleases = pub.filter((r) => trioSet.has(r.name));
      if (manifest.trio.every((t) => isRcNow(t.version))) {
        for (const r of trioReleases) {
          if (!r.newVersion.startsWith(`${base}-rc.`)) add('M-V1', `${r.name} would go ${r.oldVersion} -> ${r.newVersion}, but it must stay on ${base}-rc.<n>`);
        }
      } else if (!manifest.rcPublished) {
        for (const t of manifest.trio) {
          const r = trioReleases.find((x) => x.name === t.name);
          if (!r) add('M-V1', `${t.name} (${t.version}) is not in the plan: the first release of the line needs a minor changeset on the fixed trio so that it becomes ${base}-rc.0`);
          else if (r.newVersion !== `${base}-rc.0`) add('M-V1', `${r.name} would go ${r.oldVersion} -> ${r.newVersion}, but the first release of the line must be ${base}-rc.0`);
        }
      }
    }

    if (kind === 'main' && rcLine !== '' && !preState) {
      for (const r of pub) {
        if (r.type !== 'patch') add('M-V2', `${r.name} would get a ${r.type} bump; main only releases patch versions after 2.0.0, write the feature on the RC line`);
        if (hasPre(r.newVersion)) add('M-V2', `${r.name} would become ${r.newVersion}, a prerelease; main only releases stable versions after 2.0.0`);
      }
    }
    if (kind === 'main' && rcLine !== '' && preState?.mode === 'pre') {
      add('M-V2', 'main must not be in pre mode once RC_LINE is set');
    }

    if (kind === 'main' && preState?.mode === 'exit') {
      for (const r of manifest.releases) {
        const old = parseVersion(r.oldVersion);
        if (old && old.pre.length > 0) {
          if (r.newVersion !== coreString(old)) add('M-V3', `${r.name} is a prerelease (${r.oldVersion}) and leaves pre mode as ${r.newVersion}; it must become ${coreString(old)}`);
        } else if (r.public && hasPre(r.newVersion)) {
          add('M-V3', `${r.name} would become the prerelease ${r.newVersion} while pre mode exits`);
        }
      }
      if (manifest.exitNpmRc.length) {
        add('M-V4', `npm already has a newer RC than this branch (${manifest.exitNpmRc.join(', ')} of @crowi/api); merge the RC line again before leaving pre mode`);
      }
      if (manifest.ancestor) {
        const a = manifest.ancestor;
        if (!a.exists) add('M-V4', `origin/${a.line} is not available to check that it was merged; fetch the dev-* branches`);
        else if (!a.isAncestor) add('M-V4', `origin/${a.line} is not an ancestor of this commit; merge ${a.line} into main (and main into ${a.line} first) before leaving pre mode`);
      }
    }

    if (kind === 'main' && rcLine === '') {
      if (!preState) add('M-V5', 'RC_LINE is empty, so main must be in pre mode, but .changeset/pre.json is missing');
      else {
        for (const r of pub) {
          if (firstPre(r.newVersion) !== preState.tag) add('M-V5', `${r.name} would become ${r.newVersion}, which does not carry the pre tag '${preState.tag}'`);
        }
      }
    }

    if (kind !== 'line') {
      for (const r of pub) {
        if (r.onNpm) add('M-V6', `${r.name}@${r.newVersion} is already on npm and a version can never be reused`);
        if (r.gitTagExists) add('M-V6', `the git tag ${r.name}@${r.newVersion} already exists`);
      }
    }
    return out;
  }

  // path P
  if (manifest.empty) return out;
  const { packages, dist } = manifest;
  for (const p of packages) {
    if (p.tag !== p.mirrorTag) add('M-P1', `${p.name}@${p.version}: changesets would publish under dist-tag '${p.tag}' but the rule computes '${p.mirrorTag}'; changesets changed from what this check was written for`);
    if (p.gitTagExists) add('M-P2', `the git tag ${p.gitTag} already exists`);
  }
  if (dist.gitTagExists) add('M-P2', `the distribution git tag ${dist.gitTag} already exists`);

  if (kind === 'line') {
    for (const p of packages) {
      if (firstPre(p.version) !== 'rc') add('M-P3', `${p.name}@${p.version} is not an rc version`);
      const allowed = p.noStableOnNpm ? ['rc', 'latest'] : ['rc'];
      if (!allowed.includes(p.expectedTag)) add('M-P3', `${p.name}@${p.version} would get dist-tag '${p.expectedTag}', only 'rc' is allowed on the RC line`);
      if (manifest.trio.some((t) => t.name === p.name) && !p.version.startsWith(`${base}-rc.`)) add('M-P3', `${p.name}@${p.version} is not ${base}-rc.<n>`);
    }
    if (!dist.gitTag.startsWith(`v${base}-rc.`)) add('M-P3', `the distribution version ${dist.version} is not v${base}-rc.<n>`);
    if (dockerMovingTags(dist.docker).includes('latest')) add('M-P3', 'a Docker latest tag would be pushed from the RC line');
    if (!dist.prerelease || dist.releaseFlags.join(' ') !== '--prerelease --latest=false') add('M-P3', 'the aggregate GitHub Release must be a prerelease that is not Latest');
  } else if (rcLine !== '') {
    for (const p of packages) {
      if (hasPre(p.version)) add('M-P4', `${p.name}@${p.version} is a prerelease; main publishes stable versions only`);
      if (p.expectedTag !== 'latest') add('M-P4', `${p.name}@${p.version} would get dist-tag '${p.expectedTag}', main publishes to 'latest'`);
    }
    if (dist.version !== `v${manifest.apiVersion}`) add('M-P4', `the distribution version ${dist.version} must be v${manifest.apiVersion}`);
    if (dist.higherThanEveryStable === false) add('M-P4', `the distribution version ${dist.version} is not higher than every existing stable distribution tag`);
    const moving = dockerMovingTags(dist.docker);
    if (!moving.includes('latest')) add('M-P4', 'the Docker tags must include latest');
    if (dist.releaseFlags.join(' ') !== '--latest') add('M-P4', 'the aggregate GitHub Release must be --latest');
  } else {
    const tag = preState?.tag;
    for (const p of packages) {
      if (!tag || firstPre(p.version) !== tag) add('M-P5', `${p.name}@${p.version} does not carry the pre tag '${tag}'`);
      if (p.expectedTag !== tag && p.expectedTag !== 'latest') add('M-P5', `${p.name}@${p.version} would get dist-tag '${p.expectedTag}'`);
    }
    const moving = dockerMovingTags(dist.docker);
    if (moving.includes('latest') || (tag && !moving.includes(tag))) add('M-P5', `the Docker tags must be the version and '${tag}' only, got ${moving.join(', ')}`);
  }
  return out;
};

// ---------------------------------------------------------------------------
// output

export const renderSummary = (manifest, violations) => {
  const lines = [`## Release manifest (${manifest.kind || '-'} ${manifest.branch}, route ${manifest.path})`, ''];
  if (manifest.path === 'none') lines.push(...manifest.notes);
  else if (manifest.path === 'V') {
    lines.push('This run opens a Version PR with these versions.', '', '| package | old | new | type | note |', '|---|---|---|---|---|');
    for (const r of manifest.releases) lines.push(`| ${r.name} | ${r.oldVersion} | ${r.newVersion} | ${r.type} | ${r.public ? '' : 'version unchanged'} |`);
  } else if (manifest.empty) {
    lines.push('Nothing is waiting to be published.');
  } else {
    lines.push('This run publishes these packages.', '', '| package | version | dist-tag (changesets) | dist-tag (rule) | git tag |', '|---|---|---|---|---|');
    for (const p of manifest.packages) lines.push(`| ${p.name} | ${p.version} | ${p.tag} | ${p.expectedTag} | ${p.gitTag} |`);
    lines.push('', `Distribution: git tag \`${manifest.dist.gitTag}\`, GitHub Release \`${manifest.dist.releaseFlags.join(' ')}\``, '', 'Docker tags:', ...manifest.dist.docker.map((r) => `- ${r}`));
  }
  for (const n of manifest.notes.filter(() => manifest.path !== 'none')) lines.push('', `> ${n}`);
  lines.push('', violations.length ? '**Violations**' : '**All release rules hold.**', ...violations.map((v) => `- ${v.rule}: ${v.message}`), '');
  return lines.join('\n');
};

// ---------------------------------------------------------------------------
// CLI

const readJsonFile = (file, what) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ManifestInputError(`cannot read ${what} ${file}: ${err.message}`);
  }
};

const readPublishPlan = (root, args) => {
  if (args['publish-plan-json']) {
    const json = readJsonFile(args['publish-plan-json'], 'the publish plan');
    if (!json || !Array.isArray(json.plan)) throw new ManifestInputError(`${args['publish-plan-json']} is not a publish plan (no plan array)`);
    return json.plan.flat();
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'publish-plan-'));
  try {
    const out = path.join(dir, 'plan.json');
    try {
      execFileSync('pnpm', ['changeset', 'publish-plan', '--output', out], { cwd: root, env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      throw new ManifestInputError(`changeset publish-plan failed: ${`${err.stdout ?? ''}${err.stderr ?? ''}`.trim().slice(0, 400) || err.message}`);
    }
    return readJsonFile(out, 'the publish plan').plan.flat();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const readAncestor = (root, preState, apiCurrent) => {
  const parsed = parseVersion(apiCurrent);
  if (preState?.mode !== 'exit' || !parsed || parsed.pre.length === 0) return null;
  const line = `dev-${parsed.core[0]}.${parsed.core[1]}`;
  if (!knownLines().includes(line)) return null;
  const ref = `refs/remotes/origin/${line}`;
  if (git(root, ['rev-parse', '--verify', '--quiet', ref], { allowFail: true }) === null) return { line, exists: false, isAncestor: false };
  const isAncestor = git(root, ['merge-base', '--is-ancestor', ref, 'HEAD'], { allowFail: true }) !== null;
  return { line, exists: true, isAncestor };
};

const run = async (argv) => {
  const args = parseArgs(argv);
  const { kind, branch } = args;
  if (!branch || (kind !== 'main' && kind !== 'line') || args['rc-line'] === undefined || !args['rc-line-from']) {
    throw new ManifestInputError('usage: release-manifest.mjs --kind <main|line> --branch <branch> --rc-line <value> --rc-line-from <ref> [--root <dir>] ...');
  }
  const root = path.resolve(args.root ?? '.');

  // M-1: do not trust the gate's outputs blindly; a re-run can carry old ones.
  let rcLine;
  try {
    rcLine = readRcLineFromRef(args['rc-line-from'], { cwd: root });
  } catch (err) {
    throw new ManifestInputError(`cannot read RC_LINE from ${args['rc-line-from']}: ${err.stderr || err.message}`);
  }
  const ownKind = branchKind({ branch, rcLine, isLine: isLine(branch) });
  const mismatches = [];
  if (args['rc-line'] !== rcLine) mismatches.push(`RC_LINE is '${rcLine}' on ${args['rc-line-from']} but the gate said '${args['rc-line']}'`);
  if (kind !== ownKind) mismatches.push(`the branch kind is '${ownKind}' but the gate said '${kind}'`);
  if (mismatches.length) {
    for (const m of mismatches) process.stderr.write(`M-1 ${m}\n`);
    return 1;
  }

  const npmReader = args['npm-json'] ? npmFixtureReader(args['npm-json']) : (name) => readNpmInfo(name, { cwd: root });
  const cache = new Map();
  const npmOf = (name) => {
    if (!cache.has(name)) cache.set(name, npmReader(name));
    return cache.get(name);
  };

  const preState = readPreState(root);
  const packages = workspacePackages(root);
  const trio = trioNames(root).map((name) => ({ name, version: packages.find((p) => p.name === name)?.version }));
  const apiName = apiNameOf(trio.map((t) => t.name));
  const apiVersion = packages.find((p) => p.name === apiName)?.version;
  if (!apiVersion || trio.some((t) => !t.version)) throw new ManifestInputError('the fixed trio packages are not all in the workspace');
  const tags = (git(root, ['tag', '--list'], { allowFail: true }) ?? '').split('\n').filter(Boolean);
  const base = kind === 'line' ? lineBase(branch) : null;

  // The plan files stand in for the real plans in tests (and the rehearsal); the route
  // they imply is the route M-0 would choose for that situation.
  let route;
  let plan = null;
  if (args['release-plan-json']) {
    plan = readJsonFile(args['release-plan-json'], 'the release plan');
    route = selectPath({ changesets: plan.changesets ?? [{ id: 'plan', releases: plan.releases ?? [] }], preState });
  } else if (args['publish-plan-json']) {
    route = 'P';
  } else {
    route = await selectPathOf(root);
  }

  const inputs = { path: route, kind, branch, rcLine, base, preState, trio, apiVersion, tags, npmOf, assumePublished: (args['assume-published'] ?? '').split(',').filter(Boolean) };
  if (route === 'V') {
    plan = plan ?? (await computeReleasePlan(root));
    inputs.releases = plan.releases.map((r) => ({ name: r.name, type: r.type, oldVersion: r.oldVersion, newVersion: r.newVersion }));
    const apiCurrent = inputs.releases.find((r) => r.name === apiName)?.oldVersion ?? apiVersion;
    inputs.ancestor = readAncestor(root, preState, apiCurrent);
  } else if (route === 'P') {
    inputs.publishPlan = readPublishPlan(root, args);
  }

  const manifest = buildManifest(inputs);
  const violations = checkManifest({ kind, rcLine, base, manifest });
  const json = `${JSON.stringify({ ...manifest, violations }, null, 2)}\n`;
  process.stdout.write(json);
  if (args.out) writeFileSync(args.out, json);
  if (args.summary) appendFileSync(args.summary, renderSummary(manifest, violations));
  if (manifest.path === 'none') process.stderr.write('release-manifest: this run releases nothing (only empty changesets are waiting)\n');
  for (const v of violations) process.stderr.write(`${v.rule} ${v.message}\n`);
  return violations.length ? 1 : 0;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    process.exit(await run(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`release-manifest: ${err instanceof ManifestInputError || err.message ? err.message : err}\n`);
    process.exit(2);
  }
}
