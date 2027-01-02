import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createImportTrialCollector } from '@crowi/import-contract';
import { CONFLUENCE_DIAGNOSTIC_CODES } from './diagnostics';
import * as api from './index';
import { CONFLUENCE_OBSERVATION } from './observation';

test('exports the public functions and the plugin as its default', () => {
  expect(Object.keys(api).sort()).toEqual([
    'attachmentRef',
    'collectUserIds',
    'convertStorage',
    'createReferenceContext',
    'default',
    'linkBody',
    'parseStorage',
    'resolveConfluenceEvidence',
  ]);
  expect(api.default.importer?.sourceKind).toBe('confluence');
});

test('declares the words of the module constants, all in the form the diagnostic file accepts', () => {
  expect(api.default.importer?.observation).toBe(CONFLUENCE_OBSERVATION);
  expect(CONFLUENCE_OBSERVATION.diagnostics).toBe(CONFLUENCE_DIAGNOSTIC_CODES);
  const trial = createImportTrialCollector();
  trial.allowDeclarations();
  trial.declare(CONFLUENCE_OBSERVATION);
  const { observe } = trial.channel();
  for (const [category, kinds] of Object.entries(CONFLUENCE_OBSERVATION.kinds ?? {})) {
    for (const kind of kinds) observe({ type: 'convert', category: category as 'block', kind, result: 'converted' });
  }
  for (const request of CONFLUENCE_OBSERVATION.requests ?? []) {
    for (const field of CONFLUENCE_OBSERVATION.fields ?? []) {
      observe({ type: 'shape', request, field, expected: 'string', problem: 'type', value: 1 });
    }
  }
  // A word of the wrong form would be counted as `other`.
  expect(trial.snapshot().conversions.filter((item) => item.kind === 'other')).toEqual([]);
  expect(trial.snapshot().shapes.filter((item) => item.request === 'other' || item.field === 'other')).toEqual([]);
});

test('is a private package that cannot be published', () => {
  const manifest = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8'));
  expect(manifest.private).toBe(true);
  expect(manifest.publishConfig).toBeUndefined();
  expect(Object.keys(manifest.dependencies).sort()).toEqual(['@crowi/import-contract', '@crowi/plugin-api', 'saxes']);
});
