#!/usr/bin/env node
// Guards that, once Crowi is out of pre mode, a release which changes anything
// bundled in the Docker image also bumps the product group.
//
// Why this exists: a stable distribution version (git tag, GitHub Release,
// Docker tags) is exactly the version of the changesets `fixed` group that
// holds @crowi/api (see compute-dist-version.mjs). The image bundles the
// plugins too, but changesets does not carry a plugin bump over to @crowi/api
// or to the runner projects that pull the plugins in. A changeset that bumps
// only a plugin would therefore publish the plugin and leave the product
// version — and the image tag — where it was, and the release preflight would
// then refuse it after the Version PR merged. This check moves that failure
// to the moment the changeset is written.
//
// In pre mode it does nothing: the prerelease distribution version is a
// counter that advances on every publishing release, plugin-only or not.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { bundleClosure, indexWorkspacePackages, RUNNER_DIRS, runnerSeeds } from './bundle-manifest.mjs';
import { parsePackages } from './check-changeset-ignored-mix.mjs';

const CHANGESET_DIR = '.changeset';
const PRODUCT_ANCHOR = '@crowi/api';

/** True when `.changeset/pre.json` puts the repo in pre mode (`mode: "pre"`). */
export function isPreMode(preJson) {
  return preJson != null && preJson.mode !== 'exit';
}

/** The `fixed` group that holds @crowi/api, or just @crowi/api when there is none. */
export function productGroup(config) {
  return (config.fixed ?? []).find((group) => group.includes(PRODUCT_ANCHOR)) ?? [PRODUCT_ANCHOR];
}

/**
 * Packages bundled in the image outside the product group: the workspace
 * closure of every runner variant, minus the changesets `ignore` list (never
 * released on their own) and the product group itself. Private packages that
 * changesets still versions (e.g. @crowi/collab, built into @crowi/api) stay
 * in: nothing publishes for them alone, so their change reaches the image only
 * through a product bump.
 */
export function bundledOutsideProduct({ workspace, seedsByVariant, ignore, product }) {
  const excluded = new Set([...ignore, ...product]);
  const bundled = new Set();
  for (const seeds of seedsByVariant) {
    for (const name of bundleClosure(seeds, workspace).keys()) {
      if (!excluded.has(name)) bundled.add(name);
    }
  }
  return bundled;
}

/**
 * Across all pending changesets together: when some bump a bundled package and
 * none bumps the product group, return those changesets as `{ file, packages }`
 * (only the bundled names). Otherwise an empty list.
 */
export function findUnmatchedBundledBumps(entries, bundled, product) {
  const productSet = new Set(product);
  const offenders = [];
  let productBumped = false;
  for (const { file, source } of entries) {
    const packages = parsePackages(source);
    if (packages.some((p) => productSet.has(p))) productBumped = true;
    const hits = packages.filter((p) => bundled.has(p));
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

  const config = readJson(join(CHANGESET_DIR, 'config.json'));
  const product = productGroup(config);
  const bundled = bundledOutsideProduct({
    workspace: indexWorkspacePackages(),
    seedsByVariant: Object.keys(RUNNER_DIRS).map((variant) => runnerSeeds(variant)),
    ignore: config.ignore ?? [],
    product,
  });

  const entries = readdirSync(CHANGESET_DIR)
    .filter((name) => name.endsWith('.md') && name !== 'README.md')
    .map((name) => ({ file: join(CHANGESET_DIR, name), source: readFileSync(join(CHANGESET_DIR, name), 'utf8') }));

  const offenders = findUnmatchedBundledBumps(entries, bundled, product);
  if (!offenders.length) {
    process.stdout.write('✓ Pending changesets that touch the Docker image also bump the product group.\n');
    return 0;
  }

  process.stderr.write('\n✗ Pending changesets bump packages bundled in the Docker image, but none bumps the product group:\n\n');
  for (const { file, packages } of offenders) {
    process.stderr.write(`    ${file}: ${packages.join(', ')}\n`);
  }
  process.stderr.write(`\n  A stable release is tagged with the product version (${product.join(' / ')}).\n`);
  process.stderr.write('  Without a product bump the release would ship a changed image under an existing\n');
  process.stderr.write('  tag, and the release workflow refuses to publish it.\n');
  process.stderr.write(`\n  Add \`'${PRODUCT_ANCHOR}': patch\` to one of these changesets (the fixed group follows).\n\n`);
  return 1;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main());
