import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { indexWorkspacePackages, RUNNER_DIRS, runnerSeeds } from './bundle-manifest.mjs';
import {
  bundledOutsideProduct,
  findUnmatchedBundledBumps,
  isPreMode,
  productGroup,
} from './check-changeset-product-bump.mjs';

const PRODUCT = ['@crowi/api', '@crowi/web', '@crowi/api-contract'];
const BUNDLED = new Set(['@crowi/plugin-slack', '@crowi/plugin-api', '@crowi/collab']);

const changeset = (...packages) => ['---', ...packages.map((p) => `'${p}': patch`), '---', '', 'body'].join('\n');

test('pre mode is on only while pre.json says "pre"', () => {
  assert.equal(isPreMode({ mode: 'pre', tag: 'rc' }), true);
  assert.equal(isPreMode({ mode: 'exit', tag: 'rc' }), false);
  assert.equal(isPreMode(null), false);
});

test('productGroup picks the fixed group holding @crowi/api', () => {
  assert.deepEqual(productGroup({ fixed: [['@crowi/x', '@crowi/y'], PRODUCT] }), PRODUCT);
  assert.deepEqual(productGroup({ fixed: [] }), ['@crowi/api']);
});

test('flags a plugin-only changeset', () => {
  const problems = findUnmatchedBundledBumps([{ file: '.changeset/slack.md', source: changeset('@crowi/plugin-slack') }], BUNDLED, PRODUCT);
  assert.deepEqual(problems, [{ file: '.changeset/slack.md', packages: ['@crowi/plugin-slack'] }]);
});

test('a product bump in any pending changeset covers plugin bumps in the others', () => {
  const entries = [
    { file: '.changeset/slack.md', source: changeset('@crowi/plugin-slack') },
    { file: '.changeset/api.md', source: changeset('@crowi/api') },
  ];
  assert.deepEqual(findUnmatchedBundledBumps(entries, BUNDLED, PRODUCT), []);
});

test('any member of the fixed group counts as a product bump', () => {
  const entries = [{ file: '.changeset/a.md', source: changeset('@crowi/plugin-api', '@crowi/web') }];
  assert.deepEqual(findUnmatchedBundledBumps(entries, BUNDLED, PRODUCT), []);
});

test('ignores changesets that touch nothing in the image', () => {
  const entries = [{ file: '.changeset/cli.md', source: changeset('@crowi/cli') }];
  assert.deepEqual(findUnmatchedBundledBumps(entries, BUNDLED, PRODUCT), []);
  assert.deepEqual(findUnmatchedBundledBumps([], BUNDLED, PRODUCT), []);
});

test('reports every offending changeset, with only its bundled packages', () => {
  const entries = [
    { file: '.changeset/one.md', source: changeset('@crowi/plugin-slack', '@crowi/cli') },
    { file: '.changeset/two.md', source: changeset('@crowi/collab') },
  ];
  assert.deepEqual(findUnmatchedBundledBumps(entries, BUNDLED, PRODUCT), [
    { file: '.changeset/one.md', packages: ['@crowi/plugin-slack'] },
    { file: '.changeset/two.md', packages: ['@crowi/collab'] },
  ]);
});

test('the bundled set is the runner closure minus ignored packages and the product group', () => {
  const workspace = new Map([
    ['@crowi/api', { private: false, crowiDeps: ['@crowi/collab', '@crowi/plugin-api'] }],
    ['@crowi/collab', { private: true, crowiDeps: [] }],
    ['@crowi/plugin-api', { private: false, crowiDeps: [] }],
    ['@crowi/plugin-mermaid', { private: false, crowiDeps: ['@crowi/svg-sanitize'] }],
    ['@crowi/svg-sanitize', { private: true, crowiDeps: [] }],
    ['@crowi/cli', { private: false, crowiDeps: [] }],
  ]);
  const bundled = bundledOutsideProduct({
    workspace,
    seedsByVariant: [['@crowi/api', '@crowi/plugin-mermaid'], ['@crowi/api']],
    ignore: ['@crowi/svg-sanitize'],
    product: PRODUCT,
  });
  assert.deepEqual([...bundled].sort(), ['@crowi/collab', '@crowi/plugin-api', '@crowi/plugin-mermaid']);
});

test('in this repo, every plugin the full image ships is guarded and the product group is not', () => {
  const config = JSON.parse(readFileSync(new URL('../.changeset/config.json', import.meta.url), 'utf8'));
  const bundled = bundledOutsideProduct({
    workspace: indexWorkspacePackages(),
    seedsByVariant: Object.keys(RUNNER_DIRS).map((variant) => runnerSeeds(variant)),
    ignore: config.ignore ?? [],
    product: productGroup(config),
  });
  for (const name of runnerSeeds('full').filter((n) => n.startsWith('@crowi/plugin-'))) {
    assert.equal(bundled.has(name), true, name);
  }
  for (const name of [...productGroup(config), ...(config.ignore ?? []), '@crowi/cli']) {
    assert.equal(bundled.has(name), false, name);
  }
});
