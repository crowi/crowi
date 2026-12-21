#!/usr/bin/env node
// Guards that, once Crowi is out of pre mode, a release which publishes any
// package or changes anything bundled in the Docker image also bumps the
// product group.
//
// Why this exists: a stable distribution version (git tag, GitHub Release,
// Docker tags) is exactly the version of the changesets `fixed` group that
// holds @crowi/api (see compute-dist-version.mjs), and every publishing
// release needs a new one. Changesets does not carry a plugin (or @crowi/runner)
// bump over to @crowi/api or to the runner projects that pull the plugins in.
// A changeset that bumps only such a package would publish it and leave the
// product version — and the tag — where it was, and the release preflight
// would then refuse it after the Version PR merged. This check moves that
// failure to the moment the changeset is written.
//
// In pre mode it does nothing: the prerelease distribution version is a
// counter that advances on every publishing release, plugin-only or not. Nor
// does it right after `changeset pre exit` while the product group is still on
// a prerelease version, since that release takes the product group stable.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { bundleClosure, indexWorkspacePackages, RUNNER_DIRS, runnerSeeds } from './bundle-manifest.mjs';
import { parsePackages } from './check-changeset-ignored-mix.mjs';
import { parseVersion } from './release-tags.mjs';

const CHANGESET_DIR = '.changeset';
const PRODUCT_ANCHOR = '@crowi/api';

/** True when `.changeset/pre.json` puts the repo in pre mode (`mode: "pre"`). */
export function isPreMode(preJson) {
  return preJson != null && preJson.mode !== 'exit';
}

/**
 * True right after `changeset pre exit` while the product group is still on a
 * prerelease version: `changeset version` then takes the product group to its
 * stable version whether or not a pending changeset names it, so the release
 * gets a new distribution version anyway.
 */
export function preExitBumpsProduct(preJson, productVersion) {
  return preJson?.mode === 'exit' && parseVersion(productVersion).isPrerelease;
}

/** The `fixed` group that holds @crowi/api, or just @crowi/api when there is none. */
export function productGroup(config) {
  return (config.fixed ?? []).find((group) => group.includes(PRODUCT_ANCHOR)) ?? [PRODUCT_ANCHOR];
}

/**
 * Packages whose bump needs a product bump: every public workspace package
 * (a publish needs a new distribution version) plus the workspace closure of
 * every runner variant (it is in the image), minus the changesets `ignore`
 * list (never released on their own) and the product group itself. Private
 * packages bundled in the image (e.g. @crowi/collab, built into @crowi/api)
 * stay in: nothing publishes for them alone, so their change reaches the image
 * only through a product bump.
 */
export function releasedOutsideProduct({ workspace, seedsByVariant, ignore, product }) {
  const excluded = new Set([...ignore, ...product]);
  const names = new Set();
  for (const [name, entry] of workspace) if (!entry.private) names.add(name);
  for (const seeds of seedsByVariant) {
    for (const name of bundleClosure(seeds, workspace).keys()) names.add(name);
  }
  for (const name of excluded) names.delete(name);
  return names;
}

/**
 * Across all pending changesets together: when some bump a guarded package and
 * none bumps the product group, return those changesets as `{ file, packages }`
 * (only the guarded names). Otherwise an empty list.
 */
export function findUnmatchedBumps(entries, guarded, product) {
  const productSet = new Set(product);
  const offenders = [];
  let productBumped = false;
  for (const { file, source } of entries) {
    const packages = parsePackages(source);
    if (packages.some((p) => productSet.has(p))) productBumped = true;
    const hits = packages.filter((p) => guarded.has(p));
    if (hits.length) offenders.push({ file, packages: hits });
  }
  return productBumped ? [] : offenders;
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

function main() {
  const preFile = join(CHANGESET_DIR, 'pre.json');
  const pre = existsSync(preFile) ? readJson(preFile) : null;
  if (isPreMode(pre)) {
    process.stdout.write(`✓ Pre mode (${pre.tag}): the distribution counter covers plugin-only releases; nothing to check.\n`);
    return 0;
  }
  const productVersion = readJson(join('packages', 'api', 'package.json')).version;
  if (preExitBumpsProduct(pre, productVersion)) {
    process.stdout.write(`✓ Pre mode exit: ${PRODUCT_ANCHOR} ${productVersion} goes stable in this release; nothing to check.\n`);
    return 0;
  }

  const config = readJson(join(CHANGESET_DIR, 'config.json'));
  const product = productGroup(config);
  const guarded = releasedOutsideProduct({
    workspace: indexWorkspacePackages(),
    seedsByVariant: Object.keys(RUNNER_DIRS).map((variant) => runnerSeeds(variant)),
    ignore: config.ignore ?? [],
    product,
  });

  const entries = readdirSync(CHANGESET_DIR)
    .filter((name) => name.endsWith('.md') && name !== 'README.md')
    .map((name) => ({ file: join(CHANGESET_DIR, name), source: readFileSync(join(CHANGESET_DIR, name), 'utf8') }));

  const offenders = findUnmatchedBumps(entries, guarded, product);
  if (!offenders.length) {
    process.stdout.write('✓ Pending changesets that publish a package or touch the Docker image also bump the product group.\n');
    return 0;
  }

  process.stderr.write('\n✗ Pending changesets bump published or Docker-bundled packages, but none bumps the product group:\n\n');
  for (const { file, packages } of offenders) {
    process.stderr.write(`    ${file}: ${packages.join(', ')}\n`);
  }
  process.stderr.write(`\n  A stable release is tagged with the product version (${product.join(' / ')}).\n`);
  process.stderr.write('  Without a product bump the release would publish under an existing tag, and the\n');
  process.stderr.write('  release workflow refuses to.\n');
  process.stderr.write(`\n  Add \`'${PRODUCT_ANCHOR}': patch\` to one of these changesets (the fixed group follows).\n\n`);
  return 1;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main());
