#!/usr/bin/env node
// Guards that every publishable (non-private) workspace package can actually be
// published and installed:
//
// - It declares the `repository` metadata that npm's provenance publish
//   REQUIRES. The release publishes with `NPM_CONFIG_PROVENANCE=true`, and npm
//   rejects a package whose `repository.url` does not match the GitHub Actions
//   source repo (`E422 ... "repository.url" is ""`). Because `changeset publish`
//   publishes package-by-package, a single offender aborts the run *mid-way*,
//   leaving a partial release (some packages on npm, no Docker, no tags).
// - It does not depend on a private workspace package. A private package never
//   reaches the registry, so `npm install` of the dependent fails with E404,
//   while every build inside the monorepo keeps working.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const REPO_URL = 'https://github.com/crowi/crowi.git';
const ROOTS = ['packages', 'apps'];
const INSTALLED_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'];

/** Every workspace package.json as `{ dir, manifest }`. */
export function readWorkspaceManifests() {
  const found = [];
  for (const root of ROOTS) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root)) {
      const dir = join(root, name);
      const pkgPath = join(dir, 'package.json');
      if (!existsSync(pkgPath)) continue;
      found.push({ dir, manifest: JSON.parse(readFileSync(pkgPath, 'utf8')) });
    }
  }
  return found;
}

/** `{ name, dependency }` for each published package that needs a private one at install time. */
export function findPrivateDependencies(manifests) {
  const privateNames = new Set(manifests.filter((m) => m.private === true).map((m) => m.name));
  return manifests
    .filter((m) => m.private !== true)
    .flatMap((m) =>
      INSTALLED_FIELDS.flatMap((field) => Object.keys(m[field] ?? {}))
        .filter((dependency) => privateNames.has(dependency))
        .map((dependency) => ({ name: m.name, dependency })),
    );
}

function main() {
  const workspace = readWorkspaceManifests();
  const metadata = [];

  for (const { dir, manifest } of workspace) {
    // Private packages are never published (Docker-image sources, the web app,
    // e2e), so npm provenance never touches them.
    if (manifest.private === true) continue;

    const pkgPath = join(dir, 'package.json');
    const repo = manifest.repository;
    if (!repo || typeof repo !== 'object' || repo.url !== REPO_URL) {
      metadata.push(`${pkgPath}: repository.url must be "${REPO_URL}" (got ${JSON.stringify(repo?.url ?? null)})`);
    } else if (repo.directory !== dir) {
      metadata.push(`${pkgPath}: repository.directory must be "${dir}" (got ${JSON.stringify(repo.directory ?? null)})`);
    }
  }

  const privateDeps = findPrivateDependencies(workspace.map(({ manifest }) => manifest));

  if (metadata.length) {
    process.stderr.write('\n✗ Publishable packages are missing the npm-provenance repository metadata:\n\n');
    for (const p of metadata) process.stderr.write(`    ${p}\n`);
    process.stderr.write('\n  A publish with provenance rejects these (E422), aborting the release mid-way.\n');
    process.stderr.write('  Add to each package.json (a private package can set "private": true instead):\n\n');
    process.stderr.write(`    "repository": { "type": "git", "url": "${REPO_URL}", "directory": "packages/<name>" }\n\n`);
  }

  if (privateDeps.length) {
    process.stderr.write('\n✗ Published packages depend on private packages, so they cannot be installed from npm:\n\n');
    for (const { name, dependency } of privateDeps) process.stderr.write(`    ${name} -> ${dependency}\n`);
    process.stderr.write('\n  Publish the dependency (drop "private": true) or bundle it into the dependent.\n\n');
  }

  if (metadata.length || privateDeps.length) return 1;
  process.stdout.write('✓ All publishable packages declare repository metadata and depend only on published packages.\n');
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main());
