import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ALL_SCOPES, ISSUABLE_SCOPES, SCOPES, scopeSatisfies } from './oauth';

describe('schemas/oauth feed scopes', () => {
  it('lists the feed scopes as catalog and issuable scopes, never the admin ones', () => {
    for (const scope of ['feeds:read', 'feeds:write'] as const) {
      assert.ok(SCOPES.includes(scope));
      assert.ok(ISSUABLE_SCOPES.includes(scope));
      assert.ok(ALL_SCOPES.has(scope));
    }
    assert.ok(!ISSUABLE_SCOPES.some((scope) => scope.startsWith('admin:')));
  });

  it('implies feed read from feed write and the umbrellas, and nothing from page scopes', () => {
    assert.equal(scopeSatisfies('feeds:read', new Set(['feeds:write'])), true);
    assert.equal(scopeSatisfies('feeds:read', new Set(['read'])), true);
    assert.equal(scopeSatisfies('feeds:write', new Set(['write'])), true);
    assert.equal(scopeSatisfies('feeds:write', new Set(['read', 'feeds:read'])), false);
    const pages = new Set(['pages:read', 'pages:write']);
    assert.equal(scopeSatisfies('feeds:read', pages), false);
    assert.equal(scopeSatisfies('feeds:write', pages), false);
  });
});
