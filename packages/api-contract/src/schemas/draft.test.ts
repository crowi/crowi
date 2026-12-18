/**
 * Unit test for the `DraftSummarySchema.contentType` field. Run with `node --test`
 * (built-in runner), like the sibling `schemas/page.test.ts`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PageLinkClaimantsSchema } from './page-access';
import { PageUserSchema } from './page';
import { DraftConflictOwnerSchema, DraftSummarySchema, ListDraftsResponseSchema } from './draft';
import { UserPublicSchema } from './user-public';
import { BoundUserNamesSchema } from './admin/access';

const base = { pageId: 'p1', path: '/a', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };

describe('schemas/draft — DraftSummarySchema.contentType', () => {
  it('stays optional so a response from an older server still parses', () => {
    const parsed = DraftSummarySchema.safeParse(base);
    assert.equal(parsed.success, true);
    assert.equal(parsed.success && parsed.data.contentType, undefined);
  });

  it('accepts exactly the two content types', () => {
    for (const contentType of ['markdown', 'artifact'] as const) {
      const parsed = DraftSummarySchema.safeParse({ ...base, contentType });
      assert.equal(parsed.success && parsed.data.contentType, contentType);
    }
  });

  it('rejects an unknown or non-string content type', () => {
    for (const contentType of ['html', 'Markdown', '', null, 1]) {
      assert.equal(DraftSummarySchema.safeParse({ ...base, contentType }).success, false);
    }
  });

  it('is carried through the list response rows', () => {
    const parsed = ListDraftsResponseSchema.safeParse({ drafts: [{ ...base, contentType: 'artifact' }, base] });
    assert.equal(parsed.success, true);
  });
});

describe('schemas — deleted user marker', () => {
  const hex = 'a'.repeat(24);

  it('parses the blank deleted forms, an empty email included, and the unchanged ordinary forms', () => {
    const blank = { _id: hex, username: '', name: '', email: '', image: null, createdAt: '2026-01-01T00:00:00.000Z', deleted: true };
    assert.equal(PageUserSchema.safeParse(blank).success, true);
    assert.equal(UserPublicSchema.safeParse({ ...blank, introduction: '', admin: false, status: 4 }).success, true);
    assert.equal(DraftConflictOwnerSchema.safeParse({ id: hex, username: '', displayName: '', deleted: true }).success, true);
    assert.equal(
      PageLinkClaimantsSchema.safeParse({ claimantCount: 1, claimants: [{ userId: hex, username: '', name: '', deleted: true }], claimantsTruncated: false })
        .success,
      true,
    );
    assert.equal(BoundUserNamesSchema.safeParse({ [hex]: { name: '', username: '', deleted: true } }).success, true);

    assert.equal(PageUserSchema.safeParse({ ...blank, deleted: undefined, username: 'a', name: 'A', email: 'a@example.com' }).success, true);
    assert.equal(DraftConflictOwnerSchema.safeParse({ id: hex, username: 'a', displayName: 'A' }).success, true);
    assert.equal(BoundUserNamesSchema.safeParse({ [hex]: { name: 'A', username: 'a' } }).success, true);
  });

  it('still rejects a malformed non-empty email and a deleted marker that is not true', () => {
    const base = { _id: hex, username: 'a', name: 'A', createdAt: '2026-01-01T00:00:00.000Z' };
    assert.equal(PageUserSchema.safeParse({ ...base, email: '-' }).success, false);
    assert.equal(PageUserSchema.safeParse({ ...base, email: '', deleted: false }).success, false);
  });
});
