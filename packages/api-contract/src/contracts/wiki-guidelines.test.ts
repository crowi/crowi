/**
 * The committed OpenAPI artifact must carry both wiki-guidelines routes
 * (`generate-openapi.ts` keeps hand-maintained lists; forgetting an entry
 * silently drops the route from the spec).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { WIKI_GUIDELINES_MAX_LENGTH } from '../schemas/wiki-guidelines';
import { updateWikiGuidelinesRoute } from './admin/wiki-guidelines';
import { getWikiGuidelinesRoute } from './wiki-guidelines';

const openapi = JSON.parse(readFileSync(join(__dirname, '..', '..', 'openapi.json'), 'utf8')) as { paths: Record<string, Record<string, unknown>> };

describe('wiki-guidelines contracts', () => {
  it('declares the read and write routes', () => {
    assert.equal(getWikiGuidelinesRoute.path, '/wiki-guidelines');
    assert.equal(updateWikiGuidelinesRoute.path, '/admin/wiki-guidelines');
    assert.equal(WIKI_GUIDELINES_MAX_LENGTH, 8000);
  });

  it('openapi.json contains both paths', () => {
    assert.ok(openapi.paths['/wiki-guidelines']?.get, 'GET /wiki-guidelines missing');
    assert.ok(openapi.paths['/admin/wiki-guidelines']?.put, 'PUT /admin/wiki-guidelines missing');
  });
});
