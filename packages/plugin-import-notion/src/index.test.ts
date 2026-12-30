import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { NumberLiteral } from '@crowi/import-contract';

import * as api from './index';

test('exports the public functions and classes, and the plugin as default', () => {
  expect(Object.keys(api).sort()).toEqual([
    'NumberLiteral',
    'convertBlocks',
    'default',
    'fileSlotDigest',
    'joinMarkdown',
    'linkBody',
    'notionDiagnostic',
    'renderRowProperties',
    'renderTablePage',
    'resolveNotionEvidence',
  ]);
  expect(api.default).toMatchObject({
    name: '@crowi/plugin-import-notion',
    importer: { sourceKind: 'notion', contractVersions: ['1.0'], inputs: ['api'], adapter: { name: '@crowi/plugin-import-notion' } },
  });
  expect(api.default.importer?.adapter.version).toBe(api.default.version);
});

test('has the same NumberLiteral class as the shared HTTP helper', () => {
  expect(api.NumberLiteral).toBe(NumberLiteral);
});

test('is a private package that cannot be published', () => {
  const manifest = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8'));
  expect(manifest.private).toBe(true);
  expect(manifest.publishConfig).toBeUndefined();
  expect(Object.keys(manifest.dependencies)).toEqual(['@crowi/import-contract', '@crowi/plugin-api']);
});
