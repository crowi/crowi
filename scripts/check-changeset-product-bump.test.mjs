import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { indexWorkspacePackages, RUNNER_DIRS, runnerSeeds } from './bundle-manifest.mjs';
import { findUnmatchedBumps, isPreMode, preExitBumpsProduct, productGroup, releasedOutsideProduct } from './check-changeset-product-bump.mjs';

const PRODUCT = ['@crowi/api', '@crowi/web', '@crowi/api-contract'];
const GUARDED = new Set(['@crowi/plugin-slack', '@crowi/plugin-api', '@crowi/collab', '@crowi/cli']);

const changeset = (...packages) => ['---', ...packages.map((p) => `'${p}': patch`), '---', '', 'body'].join('\n');

test('pre mode is on only while pre.json says "pre"', () => {
  assert.equal(isPreMode({ mode: 'pre', tag: 'rc' }), true);
  assert.equal(isPreMode({ mode: 'exit', tag: 'rc' }), false);
  assert.equal(isPreMode(null), false);
});

test('after `changeset pre exit`, a prerelease product counts as bumped', () => {
  assert.equal(preExitBumpsProduct({ mode: 'exit', tag: 'rc' }, '2.0.0-rc.34'), true);
  assert.equal(preExitBumpsProduct({ mode: 'exit', tag: 'rc' }, '2.0.0'), false);
  assert.equal(preExitBumpsProduct({ mode: 'pre', tag: 'rc' }, '2.0.0-rc.34'), false);
  assert.equal(preExitBumpsProduct(null, '2.0.0-rc.34'), false);
});

test('productGroup picks the fixed group holding @crowi/api', () => {
  assert.deepEqual(productGroup({ fixed: [['@crowi/x', '@crowi/y'], PRODUCT] }), PRODUCT);
  assert.deepEqual(productGroup({ fixed: [] }), ['@crowi/api']);
});

test('flags a plugin-only changeset', () => {
  const problems = findUnmatchedBumps([{ file: '.changeset/slack.md', source: changeset('@crowi/plugin-slack') }], GUARDED, PRODUCT);
  assert.deepEqual(problems, [{ file: '.changeset/slack.md', packages: ['@crowi/plugin-slack'] }]);
});

test('a product bump in any pending changeset covers plugin bumps in the others', () => {
  const entries = [
    { file: '.changeset/slack.md', source: changeset('@crowi/plugin-slack') },
    { file: '.changeset/api.md', source: changeset('@crowi/api') },
  ];
  assert.deepEqual(findUnmatchedBumps(entries, GUARDED, PRODUCT), []);
});

test('any member of the fixed group counts as a product bump', () => {
  const entries = [{ file: '.changeset/a.md', source: changeset('@crowi/plugin-api', '@crowi/web') }];
  assert.deepEqual(findUnmatchedBumps(entries, GUARDED, PRODUCT), []);
});

test('ignores changesets that neither publish nor touch the image', () => {
  const entries = [{ file: '.changeset/site.md', source: changeset('@crowi/site') }];
  assert.deepEqual(findUnmatchedBumps(entries, GUARDED, PRODUCT), []);
  assert.deepEqual(findUnmatchedBumps([], GUARDED, PRODUCT), []);
});

test('reports every offending changeset, with only its guarded packages', () => {
  const entries = [
    { file: '.changeset/one.md', source: changeset('@crowi/plugin-slack', '@crowi/site') },
    { file: '.changeset/two.md', source: changeset('@crowi/collab') },
  ];
  assert.deepEqual(findUnmatchedBumps(entries, GUARDED, PRODUCT), [
    { file: '.changeset/one.md', packages: ['@crowi/plugin-slack'] },
    { file: '.changeset/two.md', packages: ['@crowi/collab'] },
  ]);
});

test('the guarded set is every public package plus the runner closure, minus ignored packages and the product group', () => {
  const workspace = new Map([
    ['@crowi/api', { private: false, crowiDeps: ['@crowi/collab', '@crowi/plugin-api'] }],
    ['@crowi/collab', { private: true, crowiDeps: [] }],
    ['@crowi/plugin-api', { private: false, crowiDeps: [] }],
    ['@crowi/plugin-mermaid', { private: false, crowiDeps: ['@crowi/svg-sanitize'] }],
    ['@crowi/svg-sanitize', { private: true, crowiDeps: [] }],
    ['@crowi/cli', { private: false, crowiDeps: [] }],
    ['@crowi/e2e', { private: true, crowiDeps: [] }],
  ]);
  const guarded = releasedOutsideProduct({
    workspace,
    seedsByVariant: [['@crowi/api', '@crowi/plugin-mermaid'], ['@crowi/api']],
    ignore: ['@crowi/svg-sanitize'],
    product: PRODUCT,
  });
  assert.deepEqual([...guarded].sort(), ['@crowi/cli', '@crowi/collab', '@crowi/plugin-api', '@crowi/plugin-mermaid']);
});

test('in this repo, every plugin the full image ships (outside the product group, which holds the plugin SDK) and @crowi/runner are guarded, the product group is not', () => {
  const config = JSON.parse(readFileSync(new URL('../.changeset/config.json', import.meta.url), 'utf8'));
  const guarded = releasedOutsideProduct({
    workspace: indexWorkspacePackages(),
    seedsByVariant: Object.keys(RUNNER_DIRS).map((variant) => runnerSeeds(variant)),
    ignore: config.ignore ?? [],
    product: productGroup(config),
  });
  for (const name of [...runnerSeeds('full').filter((n) => n.startsWith('@crowi/plugin-') && !productGroup(config).includes(n)), '@crowi/runner']) {
    assert.equal(guarded.has(name), true, name);
  }
  for (const name of [...productGroup(config), ...(config.ignore ?? []), '@crowi/e2e']) {
    assert.equal(guarded.has(name), false, name);
  }
});

test('in this repo, the product group holds the server, the plugin SDK and both commands, so they always share one version', () => {
  const config = JSON.parse(readFileSync(new URL('../.changeset/config.json', import.meta.url), 'utf8'));
  assert.deepEqual([...productGroup(config)].sort(), ['@crowi/admin-cli', '@crowi/api', '@crowi/api-contract', '@crowi/cli', '@crowi/plugin-api', '@crowi/web']);
});
