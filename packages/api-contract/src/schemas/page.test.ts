/**
 * Unit test for `PageSchema` (feature-page-relations-collections AC-2).
 * Run with `node --test` (built-in runner) — no jest dep, matching the
 * sibling `schemas/username.test.ts`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PastAttachmentUsageSchema } from './attachment';
import { BookmarkListRowSchema } from './bookmark';
import { RecentlyViewedPagesResponseSchema } from './me';
import {
  ARTIFACT_DIAGNOSTIC_CODES,
  ArtifactWriteRejectionSchema,
  ClaimPageLinkAccessResponseSchema,
  GetPageResponseSchema,
  ListPagesRequestSchema,
  ListPagesResponseSchema,
  PageChildSegmentSchema,
  PageListRowSchema,
  PageListRowWithCallerAccessSchema,
  PageNotGrantedErrorSchema,
  PageSchema,
  PageWithCallerAccessSchema,
  PageWithRevisionAndCallerAccessSchema,
  PageWithRevisionSchema,
  PageWriteNotGrantedErrorSchema,
  RevisionListRowSchema,
  RevisionSchema,
} from './page';
import { PageHistoryContentRowSchema } from './page-history';
import { RevisionMetaSchema } from './revision';
import { PageCallerAccessSchema, PageOperationsSchema } from './page-caller-access';
import { SearchHitSchema } from './search';
import { UserBookmarksResponseSchema, UserPagesResponseSchema } from './user';

const basePage = {
  _id: '000000000000000000000001',
  path: '/foo',
  commentCount: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  likerCount: 0,
  seenUsersCount: 0,
  isLiked: false,
  contentType: 'markdown',
};

describe('schemas/page', () => {
  describe('PageSchema', () => {
    it('accepts a Page carrying the required likerCount / seenUsersCount / isLiked fields', () => {
      const result = PageSchema.safeParse(basePage);
      assert.equal(result.success, true);
    });

    it('rejects a Page missing likerCount', () => {
      const { likerCount: _likerCount, ...rest } = basePage;
      const result = PageSchema.safeParse(rest);
      assert.equal(result.success, false);
    });

    it('rejects a Page missing seenUsersCount', () => {
      const { seenUsersCount: _seenUsersCount, ...rest } = basePage;
      const result = PageSchema.safeParse(rest);
      assert.equal(result.success, false);
    });

    it('rejects a Page missing isLiked', () => {
      const { isLiked: _isLiked, ...rest } = basePage;
      const result = PageSchema.safeParse(rest);
      assert.equal(result.success, false);
    });

    it('rejects a negative likerCount', () => {
      const result = PageSchema.safeParse({ ...basePage, likerCount: -1 });
      assert.equal(result.success, false);
    });

    it('rejects a non-integer seenUsersCount', () => {
      const result = PageSchema.safeParse({ ...basePage, seenUsersCount: 1.5 });
      assert.equal(result.success, false);
    });

    it('strips an incoming liker array field — it is not part of the schema (C-API)', () => {
      const result = PageSchema.safeParse({ ...basePage, liker: ['000000000000000000000002'] });
      assert.equal(result.success, true);
      if (result.success) {
        assert.equal('liker' in result.data, false);
      }
    });
  });

  describe('D-4(6)のportalPathOccupied必須・true/falseを保持、null/省略/不正型を拒否', () => {
    const baseList = { pages: [], pager: { prev: null, next: null, offset: 0 }, portalPage: null, total: 0 };

    describe('keeps portalPathOccupied as the boolean the server sent', () => {
      it('D-4(6)のportalPathOccupied必須・true/falseを保持、null/省略/不正型を拒否', () => {
        for (const portalPathOccupied of [true, false]) {
          const result = ListPagesResponseSchema.safeParse({ ...baseList, portalPathOccupied });
          assert.equal(result.success, true);
          if (result.success) assert.equal(result.data.portalPathOccupied, portalPathOccupied);
        }
      });
    });

    describe('rejects a listing without portalPathOccupied, or with a null or non-boolean value', () => {
      it('D-4(6)のportalPathOccupied必須・true/falseを保持、null/省略/不正型を拒否', () => {
        assert.equal(ListPagesResponseSchema.safeParse(baseList).success, false);
        for (const portalPathOccupied of [null, 'true', 1, 0]) {
          assert.equal(ListPagesResponseSchema.safeParse({ ...baseList, portalPathOccupied }).success, false);
        }
      });
    });
  });

  describe('list prefix field and applied metadata schema', () => {
    it('keeps the legacy defaults when path_prefix is absent', () => {
      const parsed = ListPagesRequestSchema.parse({});
      assert.equal(parsed.limit, 50);
      assert.equal(parsed.offset, 0);
      assert.equal(parsed.include_deleted, false);
      assert.equal(parsed.sort, 'updatedAt');
      assert.equal(parsed.order, 'desc');
      assert.equal(parsed.path_prefix, undefined);
    });

    it('rejects an empty or slash-less path_prefix', () => {
      assert.equal(ListPagesRequestSchema.safeParse({ path_prefix: '' }).success, false);
      assert.equal(ListPagesRequestSchema.safeParse({ path_prefix: 'team' }).success, false);
    });

    it('accepts root and prefixes carrying regex symbols literally', () => {
      for (const value of ['/', '/team', '/team/', '/a.b[c]+*?\\$', '/日本語']) {
        const result = ListPagesRequestSchema.safeParse({ path_prefix: value });
        assert.equal(result.success, true, value);
        if (result.success) {
          assert.equal(result.data.path_prefix, value);
        }
      }
    });

    it('accepts a row with a backlinkCount of zero or more and refuses a negative or fractional one', () => {
      const listing = (row: Record<string, unknown>) => ({
        pages: [{ ...basePage, access: null, ...row }],
        pager: { prev: null, next: null, offset: 0 },
        total: 1,
        portalPathOccupied: false,
      });
      for (const row of [{}, { backlinkCount: 0 }, { backlinkCount: 3 }]) {
        assert.equal(ListPagesResponseSchema.safeParse(listing(row)).success, true, JSON.stringify(row));
      }
      for (const backlinkCount of [-1, 1.5, '2', null]) {
        assert.equal(ListPagesResponseSchema.safeParse(listing({ backlinkCount })).success, false, String(backlinkCount));
      }
    });

    it('keeps appliedPathPrefix optional on the response', () => {
      const base = { pages: [], pager: { prev: null, next: null, offset: 0 }, total: 0, portalPathOccupied: false };
      assert.equal(ListPagesResponseSchema.safeParse(base).success, true);
      assert.equal(ListPagesResponseSchema.safeParse({ ...base, appliedPathPrefix: '/team' }).success, true);
      assert.equal(ListPagesResponseSchema.safeParse({ ...base, appliedPathPrefix: 1 }).success, false);
    });
  });
  describe('ArtifactWriteRejectionSchema diagnosticCode (AC-AAG-5)', () => {
    const envelope = (extra: Record<string, unknown> = {}) => ({
      error: { code: 'ARTIFACT_WRITE_REJECTED', reason: 'EXTERNAL_REFERENCE', ruleId: 'AI-R11', message: 'm', ...extra },
    });

    it('accepts an envelope with and without a code', () => {
      assert.equal(ArtifactWriteRejectionSchema.safeParse(envelope()).success, true);
      for (const code of ARTIFACT_DIAGNOSTIC_CODES) {
        const parsed = ArtifactWriteRejectionSchema.safeParse(envelope({ diagnosticCode: code }));
        assert.equal(parsed.success && parsed.data.error.diagnosticCode, code);
      }
    });

    it('rejects an unknown code and keeps required fields required', () => {
      assert.equal(ArtifactWriteRejectionSchema.safeParse(envelope({ diagnosticCode: 'NOPE' })).success, false);
      assert.equal(ArtifactWriteRejectionSchema.safeParse(envelope({ ruleId: undefined })).success, false);
    });

    it('strips extra fields', () => {
      const parsed = ArtifactWriteRejectionSchema.safeParse(envelope({ href: '/admin', detail: 'x' }));
      assert.equal(parsed.success, true);
      assert.deepEqual(Object.keys(parsed.success ? parsed.data.error : {}).sort(), ['code', 'message', 'reason', 'ruleId']);
    });
  });

  describe('list rows (body-less revision)', () => {
    const leanRevision = { _id: '000000000000000000000002', path: '/foo', format: 'markdown', createdAt: '2026-01-01T00:00:00.000Z', contentType: 'markdown' };
    const leanPage = { ...basePage, revision: leanRevision };

    it('is accepted by every list response and the detail schemas still require a body', () => {
      assert.equal(PageListRowSchema.safeParse(leanPage).success, true);
      assert.equal(
        ListPagesResponseSchema.safeParse({
          pages: [{ ...leanPage, access: null }],
          pager: { prev: null, next: null, offset: 0 },
          total: 1,
          portalPathOccupied: false,
        }).success,
        true,
      );
      assert.equal(SearchHitSchema.safeParse({ pageId: 'p', path: '/foo', bookmarkCount: 0, page: { ...leanPage, access: null } }).success, true);
      assert.equal(RecentlyViewedPagesResponseSchema.safeParse({ pages: [leanPage] }).success, true);
      assert.equal(UserPagesResponseSchema.safeParse({ pages: [leanPage], pager: { prev: null, next: null, offset: 0 }, total: 1 }).success, true);
      const bookmark = { _id: 'b', page: leanPage, user: 'u', createdAt: '2026-01-01T00:00:00.000Z' };
      assert.equal(BookmarkListRowSchema.safeParse(bookmark).success, true);
      assert.equal(UserBookmarksResponseSchema.safeParse({ bookmarks: [bookmark], pager: { prev: null, next: null, offset: 0 }, total: 1 }).success, true);
      assert.equal(RevisionSchema.safeParse(leanRevision).success, false);
      assert.equal(PageWithRevisionSchema.safeParse(leanPage).success, false);
    });

    it('has no body / meta / AST in its shape', () => {
      const keys = Object.keys(RevisionListRowSchema.shape);
      for (const omitted of ['body', 'meta', 'renderedAst', 'renderedAstArtifactKey']) assert.equal(keys.includes(omitted), false);
    });
  });
});

describe('caller access on read schemas', () => {
  const operations = { readContent: true, addComment: false, editContent: false, revertRevision: false, writeAttachments: false, changePolicy: false };
  const access = { authorityMode: 'model', accountLevel: 'read', effectiveLevel: 'read', operations };
  const revision = {
    _id: '000000000000000000000002',
    path: '/foo',
    body: '',
    format: 'markdown',
    createdAt: '2026-01-01T00:00:00.000Z',
    contentType: 'markdown',
  };

  it('validates the six booleans and the level enums', () => {
    assert.equal(PageOperationsSchema.safeParse(operations).success, true);
    assert.equal(PageOperationsSchema.safeParse({ ...operations, changePolicy: undefined }).success, false);
    assert.equal(PageOperationsSchema.safeParse({ ...operations, readContent: 'yes' }).success, false);
    assert.equal(PageCallerAccessSchema.safeParse(access).success, true);
    assert.equal(PageCallerAccessSchema.safeParse({ ...access, accountLevel: 'owner' }).success, false);
    assert.equal(PageCallerAccessSchema.safeParse({ ...access, authorityMode: 'legacy' }).success, false);
  });

  it('requires access (null or a value) on the read schemas', () => {
    for (const schema of [PageWithCallerAccessSchema, PageListRowWithCallerAccessSchema]) {
      assert.equal(schema.safeParse(basePage).success, false);
      assert.equal(schema.safeParse({ ...basePage, access: null }).success, true);
      assert.equal(schema.safeParse({ ...basePage, access }).success, true);
    }
    const detail = { ...basePage, revision };
    assert.equal(PageWithRevisionAndCallerAccessSchema.safeParse(detail).success, false);
    assert.equal(GetPageResponseSchema.safeParse({ page: detail }).success, false);
    assert.equal(GetPageResponseSchema.safeParse({ page: { ...detail, access: null } }).success, true);
    assert.equal(SearchHitSchema.safeParse({ pageId: basePage._id, page: basePage, score: 1 }).success, false);
  });

  it('keeps access optional on the base and mutation schemas, and on the claim response', () => {
    assert.equal(PageSchema.safeParse(basePage).success, true);
    assert.equal(PageSchema.safeParse({ ...basePage, access: null }).success, true);
    assert.equal(PageWithRevisionSchema.safeParse({ ...basePage, revision }).success, true);
    const claim = ClaimPageLinkAccessResponseSchema.safeParse({ page: { ...basePage, revision }, granted: true });
    assert.equal(claim.success, true);
    assert.equal(claim.success && claim.data.granted, true);
    assert.equal(ClaimPageLinkAccessResponseSchema.safeParse({ page: { ...basePage, revision } }).success, false);
  });

  it('requires pageAccess / portalAccess on child segments', () => {
    const row = { segment: 'a', path: '/a/', isPage: false, hasPortal: false, count: 0 };
    assert.equal(PageChildSegmentSchema.safeParse(row).success, false);
    assert.equal(PageChildSegmentSchema.safeParse({ ...row, pageAccess: null, portalAccess: null }).success, true);
    assert.equal(PageChildSegmentSchema.safeParse({ ...row, pageAccess: access, portalAccess: null }).success, true);
  });

  it('documents what null means on every nullable access field', () => {
    for (const schema of [
      PageWithCallerAccessSchema.shape.access,
      PageSchema.shape.access,
      PageChildSegmentSchema.shape.pageAccess,
      PageChildSegmentSchema.shape.portalAccess,
    ]) {
      assert.match(schema.description ?? '', /null means unknown/);
    }
  });
});

describe('PageWriteNotGrantedErrorSchema', () => {
  const base = { code: 'PAGE_NOT_GRANTED', message: 'Page is not granted for the user' };

  it('requires the literal edit level in details', () => {
    assert.equal(PageWriteNotGrantedErrorSchema.safeParse({ error: { ...base, details: { requiredLevel: 'edit' } } }).success, true);
    assert.equal(PageWriteNotGrantedErrorSchema.safeParse({ error: base }).success, false);
    assert.equal(PageWriteNotGrantedErrorSchema.safeParse({ error: { ...base, details: {} } }).success, false);
    assert.equal(PageWriteNotGrantedErrorSchema.safeParse({ error: { ...base, details: { requiredLevel: 'manage' } } }).success, false);
  });

  it('keeps the read refusal code/message-only', () => {
    assert.equal(PageNotGrantedErrorSchema.safeParse({ error: base }).success, true);
    const parsed = PageNotGrantedErrorSchema.parse({ error: { ...base, details: { requiredLevel: 'edit' } } });
    assert.equal('details' in parsed.error, false);
  });
});

describe('dateKnown', () => {
  const revision = { _id: '000000000000000000000002', path: '/foo', createdAt: '2026-01-01T00:00:00.000Z', contentType: 'markdown' };
  const author = { _id: 'u', username: 'u', name: 'U', email: 'u@example.com', createdAt: '2026-01-01T00:00:00.000Z' };
  const schemas = [
    ['RevisionSchema', RevisionSchema, { ...revision, body: 'b' }],
    ['RevisionMetaSchema', RevisionMetaSchema, revision],
    [
      'PageHistoryContentRowSchema',
      PageHistoryContentRowSchema,
      { type: 'content_revision', id: 'r', revisionId: 'r', sequence: 1, occurredAt: '2026-01-01T00:00:00.000Z', actor: null },
    ],
    [
      'PastAttachmentUsageSchema',
      PastAttachmentUsageSchema.shape.referencingRevisions.element,
      { revisionId: 'r', createdAt: '2026-01-01T00:00:00.000Z', author },
    ],
  ] as const;

  it('accepts false or nothing, and rejects true, null and a string', () => {
    for (const [name, schema, row] of schemas) {
      assert.equal(schema.safeParse(row).success, true, name);
      assert.equal(schema.safeParse({ ...row, dateKnown: false }).success, true, name);
      for (const dateKnown of [true, null, 'false']) assert.equal(schema.safeParse({ ...row, dateKnown }).success, false, `${name} ${dateKnown}`);
    }
  });
});
