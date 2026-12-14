// The `since` frontmatter key of the docs pages (apps/crowi-site).
// Run: node --test scripts/site-docs-since.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { docs } from '../apps/crowi-site/source.config.ts';

const siteDir = join(dirname(fileURLToPath(import.meta.url)), '../apps/crowi-site');

const parse = (frontmatter) => docs.docs.schema.safeParse({ title: 'Page', ...frontmatter });

test('the docs schema accepts a "<major>.<minor>" since, or none', () => {
  assert.equal(parse({ since: '2.1' }).data.since, '2.1');
  assert.equal(parse({}).success, true);
});

test('the docs schema rejects any other since', () => {
  for (const since of ['v2.1', '2.1.0', 2.1]) {
    assert.equal(parse({ since }).success, false, JSON.stringify(since));
  }
});

test('both dictionaries carry the badge text with a {version} placeholder', () => {
  for (const locale of ['ja', 'en']) {
    const { docsPage } = JSON.parse(readFileSync(join(siteDir, `src/dictionaries/${locale}.json`), 'utf8'));
    assert.match(docsPage.since, /\{version\}/, locale);
  }
});
