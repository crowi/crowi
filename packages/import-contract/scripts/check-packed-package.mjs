#!/usr/bin/env node
// Packs the built package and uses the tarball from a consumer outside the
// workspace, so a broken export, missing file or workspace-only dependency
// fails here instead of after publishing.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const NAME = '@crowi/import-contract';
const API_CONTRACT = '@crowi/api-contract';
const API_CONTRACT_DIR = join(PACKAGE_DIR, '..', 'api-contract');

const RUNTIME_DEPENDENCIES = [
  API_CONTRACT,
  '@types/hast',
  '@types/mdast',
  '@types/unist',
  'github-slugger',
  'jiti',
  'mdast-util-to-string',
  'micromark',
  'micromark-util-decode-string',
  'parse5',
  'remark-breaks',
  'remark-emoji',
  'remark-frontmatter',
  'remark-gfm',
  'remark-math',
  'remark-parse',
  'unified',
  'zod',
];

/** Packs `packageDir` and unpacks it as `name` under the consumer's node_modules. */
function installPacked(temp, consumer, packageDir, name) {
  const destination = mkdtempSync(join(temp, 'pack-'));
  run('pnpm', ['pack', '--pack-destination', destination], { cwd: packageDir });
  const tarball = readdirSync(destination).find((file) => file.endsWith('.tgz'));
  assert.ok(tarball, `pnpm pack produced no tarball for ${name}`);
  const installed = join(consumer, 'node_modules', name);
  mkdirSync(installed, { recursive: true });
  run('tar', ['-xzf', join(destination, tarball), '-C', installed, '--strip-components=1']);
  return installed;
}

const run = (command, args, options) => execFileSync(command, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', ...options });

const CONSUMER_BODY = `
assert.equal(canonicalJson({ b: 1, a: 2 }, 100).toString(), '{"a":2,"b":1}');
assert.equal(sha256Hex(new Uint8Array(0)), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
assert.equal(BundleSourceSchema.safeParse({}).success, false);

const body = '[a](https://x.example/) @alice <img src="y.png">';
const destinations = enumerateBodyDestinations(body);
assert.deepEqual(destinations.map((d) => d.kind), ['link', 'mention', 'html-image']);
const revision = {
  kind: 'revision',
  ref: encodeBundleRef('revision', 'r1'),
  page: encodeBundleRef('page', 'p1'),
  body,
};
const links = destinations.map((d) => classifyBodyDestination(revision, d, { type: 'unresolved', reason: 'unsupported' }).link);
validateBodyDestinations(revision, links);
assert.throws(() => validateBodyDestinations(revision, []), { code: 'import.link.missing_destination' });
`;

const TYPED_SOURCE = `
import {
  type BodyDestination,
  BUNDLE_SCHEMA_VERSION,
  type BundleManifest,
  BundleWriter,
  canonicalJson,
  classifyBodyDestination,
  enumerateBodyDestinations,
  type ImportRecord,
  type LinkEvidence,
  type RevisionRecord,
  type SourceRef,
  validateBodyDestinations,
} from '${NAME}';

const version: BundleManifest['schemaVersion'] = BUNDLE_SCHEMA_VERSION;
const bytes: Uint8Array = canonicalJson({ version }, 100);
export function describe(record: ImportRecord, ref: SourceRef): string {
  return record.kind + ref.entityKind + bytes.length + BundleWriter.name;
}
export function links(revision: RevisionRecord, evidence: LinkEvidence): void {
  const destinations: BodyDestination[] = enumerateBodyDestinations(revision.body);
  validateBodyDestinations(
    revision,
    destinations.map((destination) => classifyBodyDestination(revision, destination, evidence).link),
  );
}
`;

function main() {
  const require = createRequire(join(PACKAGE_DIR, 'package.json'));
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'crowi-import-contract-')));
  try {
    const consumer = join(temp, 'consumer');
    const installed = installPacked(temp, consumer, PACKAGE_DIR, NAME);
    const installedContract = installPacked(temp, consumer, API_CONTRACT_DIR, API_CONTRACT);

    const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
    const source = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8'));
    assert.equal(manifest.name, NAME);
    assert.equal(manifest.version, source.version);
    assert.deepEqual(manifest.repository, source.repository);
    assert.deepEqual(manifest.publishConfig, source.publishConfig);
    assert.deepEqual(manifest.exports, source.exports);
    assert.deepEqual(Object.keys(manifest.dependencies).sort(), [...RUNTIME_DEPENDENCIES].sort());
    for (const [dependency, range] of Object.entries(manifest.dependencies)) {
      assert.match(range, /^\^?\d+\.\d+\.\d+(-[\w.]+)?$/, `${dependency} has a range that does not install outside the workspace: ${range}`);
    }
    for (const field of ['peerDependencies', 'optionalDependencies']) assert.equal(manifest[field], undefined);
    const entries = ['README.md', manifest.main, manifest.module, manifest.types, ...Object.values(manifest.exports['.'])];
    for (const file of entries) assert.ok(existsSync(join(installed, file)), `missing from the tarball: ${file}`);

    // Only what an install of this package would bring, plus Node's types. The
    // packed api-contract stands in for its registry copy, so its own
    // dependencies are linked too.
    const link = (from, dependency) => {
      const target = join(consumer, 'node_modules', dependency);
      if (existsSync(target)) return;
      mkdirSync(dirname(target), { recursive: true });
      symlinkSync(realpathSync(join(from, 'node_modules', dependency)), target);
    };
    for (const dependency of RUNTIME_DEPENDENCIES.filter((name) => name !== API_CONTRACT)) link(PACKAGE_DIR, dependency);
    const contract = JSON.parse(readFileSync(join(installedContract, 'package.json'), 'utf8'));
    for (const dependency of Object.keys(contract.dependencies)) link(API_CONTRACT_DIR, dependency);
    link(PACKAGE_DIR, '@types/node');

    const env = { ...process.env };
    delete env.NODE_PATH;
    writeFileSync(
      join(consumer, 'consumer.cjs'),
      `const assert = require('node:assert/strict');
assert.equal(require.resolve('${NAME}'), ${JSON.stringify(join(installed, manifest.main))});
const { canonicalJson, sha256Hex, BundleSourceSchema, enumerateBodyDestinations, classifyBodyDestination, validateBodyDestinations, encodeBundleRef } = require('${NAME}');
${CONSUMER_BODY}`,
    );
    writeFileSync(
      join(consumer, 'consumer.mjs'),
      `import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { canonicalJson, sha256Hex, BundleSourceSchema, enumerateBodyDestinations, classifyBodyDestination, validateBodyDestinations, encodeBundleRef } from '${NAME}';
assert.equal(fileURLToPath(import.meta.resolve('${NAME}')), ${JSON.stringify(join(installed, manifest.module))});
${CONSUMER_BODY}`,
    );
    run(process.execPath, ['consumer.cjs'], { cwd: consumer, env });
    run(process.execPath, ['consumer.mjs'], { cwd: consumer, env });

    writeFileSync(join(consumer, 'consumer.cts'), TYPED_SOURCE);
    writeFileSync(join(consumer, 'consumer.mts'), TYPED_SOURCE);
    const tsc = require.resolve('typescript/bin/tsc');
    const flags = ['--noEmit', '--strict', '--module', 'nodenext', '--moduleResolution', 'nodenext', '--target', 'es2022', '--types', 'node'];
    run(process.execPath, [tsc, ...flags, '--skipLibCheck', 'false', 'consumer.cts', 'consumer.mts'], {
      cwd: consumer,
      env,
      stdio: 'inherit',
    });
    process.stdout.write(`✓ ${NAME} ${manifest.version}: the packed tarball loads and type-checks from outside the workspace.\n`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

main();
