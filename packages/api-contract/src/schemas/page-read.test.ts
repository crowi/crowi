import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PageReadRequestSchema, PageUnreadRequestSchema } from './page-read';

describe('page read requests', () => {
  it('takes page_id and an optional revision_id, and nothing else', () => {
    assert.equal(PageReadRequestSchema.safeParse({ page_id: 'p' }).success, true);
    assert.equal(PageReadRequestSchema.safeParse({ page_id: 'p', revision_id: 'r' }).success, true);
    assert.equal(PageReadRequestSchema.safeParse({}).success, false);
    assert.equal(PageReadRequestSchema.safeParse({ page_id: 'p', revisionId: 'r' }).success, false);
  });

  it('takes only page_id to mark unread', () => {
    assert.equal(PageUnreadRequestSchema.safeParse({ page_id: 'p' }).success, true);
    assert.equal(PageUnreadRequestSchema.safeParse({ page_id: 'p', revision_id: 'r' }).success, false);
  });
});
