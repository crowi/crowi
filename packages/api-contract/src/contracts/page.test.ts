/**
 * Pure-data assertions over the
 * `page` contract's RFC-0020 write-path additions: create/update declare the
 * `x-crowi-page-content-type` header, revert does not, and the 400/413/422/
 * 500 response union (plus update's existing 409) is registered on the
 * right routes. Run with `node --test` (built-in runner), matching
 * `contracts/admin/index.test.ts` — pure-data over `createRoute(...)`
 * output needs no jest/vitest dependency.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type { z } from '@hono/zod-openapi';
import { InsufficientScopeErrorSchema } from '../schemas/oauth';
import {
  HierarchyConfirmationRequiredErrorSchema,
  HierarchyDestructiveConfirmationRequiredErrorSchema,
  HierarchyPendingResponseSchema,
  MovePagePreviewRequestSchema,
  MovePreviewSchema,
  PageIdPreviewRequestSchema,
  PolicyChoiceRequiredErrorSchema,
  PreviewStaleErrorSchema,
} from '../schemas/page';
import {
  cancelPageCreationRoute,
  createPageRoute,
  deletePageRoute,
  getPageRoute,
  listPageChildrenRoute,
  listPagesRoute,
  movePagePreviewRoute,
  renamePageRoute,
  renameSubtreeRoute,
  restorePagePreviewRoute,
  resumePageCreationRoute,
  revertDeletedPageRoute,
  revertToRevisionRoute,
  trashPagePreviewRoute,
  updatePageRoute,
} from './page';

describe('page write contracts (RFC-0020)', () => {
  it('createPageRoute declares the x-crowi-page-content-type header', () => {
    const headers = createPageRoute.request.headers;
    assert.ok(headers, 'createPageRoute.request.headers is not declared');
    assert.ok('x-crowi-page-content-type' in headers.shape, 'createPageRoute is missing the x-crowi-page-content-type header');
  });

  it('updatePageRoute declares the x-crowi-page-content-type header', () => {
    const headers = updatePageRoute.request.headers;
    assert.ok(headers, 'updatePageRoute.request.headers is not declared');
    assert.ok('x-crowi-page-content-type' in headers.shape, 'updatePageRoute is missing the x-crowi-page-content-type header');
  });

  it('revertToRevisionRoute does NOT declare the x-crowi-page-content-type header', () => {
    assert.ok(
      !('headers' in revertToRevisionRoute.request),
      'revertToRevisionRoute must not accept a content-type header — it re-derives kind from the target Revision',
    );
  });

  const expectedStatuses = ['400', '413', '422', '500'];

  for (const [name, route] of [
    ['createPageRoute', createPageRoute],
    ['updatePageRoute', updatePageRoute],
    ['revertToRevisionRoute', revertToRevisionRoute],
  ] as const) {
    it(`${name} registers 400/413/422/500 responses`, () => {
      for (const status of expectedStatuses) {
        assert.ok(status in route.responses, `${name} is missing a ${status} response`);
      }
    });
  }

  for (const [name, route] of [
    ['createPageRoute', createPageRoute],
    ['updatePageRoute', updatePageRoute],
    ['revertToRevisionRoute', revertToRevisionRoute],
  ] as const) {
    it(`AC-AAG-5 ${name} 400 client schema keeps diagnosticCode / reason / ruleId / target`, () => {
      const response = route.responses['400'];
      const schema = response.content['application/json'].schema;
      const body = {
        error: {
          code: 'ARTIFACT_WRITE_REJECTED',
          reason: 'EXTERNAL_REFERENCE',
          ruleId: 'AI-R11',
          diagnosticCode: 'PAGE_LINK_RESERVED_ROUTE',
          message: 'fixed',
          target: 'a[href]',
          extra: 'dropped',
        },
      };
      const parsed = schema.safeParse(body);
      assert.equal(parsed.success, true);
      const { extra: _extra, ...kept } = body.error;
      assert.deepEqual(parsed.data, { error: kept });

      const generic = schema.safeParse({ error: { code: 'VALIDATION_ERROR', message: 'bad' } });
      assert.equal(generic.success, true);
    });
  }

  it('409 is registered on updatePageRoute (stale revision_id) and createPageRoute (an accepted creation that cannot publish), not revert', () => {
    assert.ok('409' in updatePageRoute.responses, 'updatePageRoute is missing its existing 409 (stale revision_id)');
    assert.ok('409' in createPageRoute.responses, 'createPageRoute is missing the creation conflict 409');
    assert.ok(!('409' in revertToRevisionRoute.responses), 'revertToRevisionRoute must not declare a 409 — 422 covers delivery-not-configured');
  });
});

describe('page creation contracts (RFC-0026 lease-less creation)', () => {
  it('createPageRoute answers a created page (200), an accepted pending creation (202) and a conflict (409)', () => {
    for (const status of ['200', '202', '409']) assert.ok(status in createPageRoute.responses, `createPageRoute is missing ${status}`);
  });

  it('the author resume and cancel routes take the page id alone and answer 200/202/404/409', () => {
    assert.equal(resumePageCreationRoute.method, 'post');
    assert.equal(resumePageCreationRoute.path, '/pages/{pageId}/creation/resume');
    assert.equal(cancelPageCreationRoute.method, 'delete');
    assert.equal(cancelPageCreationRoute.path, '/pages/{pageId}/creation');
    for (const route of [resumePageCreationRoute, cancelPageCreationRoute]) {
      assert.ok(!('body' in route.request), `${route.path} must not take a request body`);
      for (const status of ['200', '404', '409']) assert.ok(status in route.responses, `${route.method} ${route.path} is missing ${status}`);
    }
    assert.ok('202' in resumePageCreationRoute.responses, 'resume is missing its pending 202');
  });
});

/** The schema registered for one status of a route, as zod can parse with it. */
const schemaOf = (route: { responses: Record<string, unknown> }, status: string): z.ZodType => {
  const response = route.responses[status] as { content?: { 'application/json'?: { schema?: z.ZodType } } } | undefined;
  const schema = response?.content?.['application/json']?.schema;
  assert.ok(schema, `no ${status} schema`);
  return schema;
};

const conflict = (code: string, message: string, details?: Record<string, unknown>) => ({ error: details ? { code, message, details } : { code, message } });

const BUSY = conflict('AUTHORIZATION_OPERATION_IN_PROGRESS', 'Another authorization operation is in progress');
const UNUSABLE = conflict('POLICY_UNUSABLE', 'Hierarchy policy is unavailable');
const STALE = conflict('PREVIEW_STALE', 'Move preview is stale');
const CHOICE = conflict('POLICY_CHOICE_REQUIRED', 'A permitted move strategy is required');
const SCOPE = conflict('HIERARCHY_CONFIRMATION_REQUIRED', 'Hierarchy confirmation is required', { digest: 'v1.abc' });
const DESTRUCTIVE = conflict('DESTRUCTIVE_CONFIRMATION_REQUIRED', 'Destructive confirmation is required', {
  digest: 'd'.repeat(64),
  reason: 'no-actionable-manager',
});
const IN_USE = conflict('POLICY_IN_USE', 'Page policy is still in use');
const IDENTITY = conflict('OPERATION_IDENTITY_CONFLICT', 'Operation identity is ambiguous');
const REVISION = conflict('PAGE_REVISION_ERROR', 'Revision error.');
const KEY = conflict('IDEMPOTENCY_KEY_CONFLICT', 'This Idempotency-Key was already used for a different request.');
const MOVING = conflict('PAGE_TRANSITION_IN_PROGRESS', 'This page is being moved by another operation.');

const parses = (schema: z.ZodType, value: unknown): boolean => schema.safeParse(value).success;

describe('path operation contracts (RFC-0026 M / E-6 / E-7) — AC-13', () => {
  const preview = {
    mode: 'model',
    sameScope: false,
    visiblePageCount: 3,
    visibleAnchorCount: 1,
    canExecute: false,
    allowedStrategies: [
      { strategy: 'adopt-destination', allowed: true, reason: null },
      { strategy: 'keep-original', allowed: false, reason: 'root-page-required' },
    ],
    previewToken: 'v1.token',
    effects: [
      { kind: 'source-remainder', visiblePageCount: 0 },
      { kind: 'destination-absorption', visiblePageCount: 2 },
      { kind: 'restore-self', visiblePageCount: 0 },
      { kind: 'flatten', visiblePageCount: 1 },
    ],
    confirmation: { scopeEffect: { digest: 'v1.token' } },
  };

  it('M-1: a move preview is exactly one of the id form and the path form, both strict', () => {
    assert.ok(parses(MovePagePreviewRequestSchema, { page_id: 'p', new_path: '/b' }));
    assert.ok(
      parses(MovePagePreviewRequestSchema, { page_id: 'p', new_path: '/b', include_descendants: true, create_redirect: false, strategy: 'keep-original' }),
    );
    assert.ok(parses(MovePagePreviewRequestSchema, { old_path: '/a/', new_path: '/b', create_redirect: true }));
    // Both forms at once, neither form, an unknown key, or an id form field on the path form: refused.
    assert.ok(!parses(MovePagePreviewRequestSchema, { page_id: 'p', old_path: '/a', new_path: '/b' }));
    assert.ok(!parses(MovePagePreviewRequestSchema, { new_path: '/b' }));
    assert.ok(!parses(MovePagePreviewRequestSchema, { page_id: 'p', new_path: '/b', previewToken: 'x' }));
    assert.ok(!parses(MovePagePreviewRequestSchema, { old_path: '/a', new_path: '/b', include_descendants: true }));
    assert.ok(!parses(MovePagePreviewRequestSchema, { page_id: 'p', new_path: '/b', strategy: 'something-else' }));
    // An omitted create_redirect is absent, not true: the server reads it as false, the same as the execute.
    const parsed = MovePagePreviewRequestSchema.parse({ page_id: 'p', new_path: '/b' });
    assert.equal((parsed as { create_redirect?: boolean }).create_redirect, undefined);
  });

  it('M-1: a trash or restore preview takes the page id alone (a restore names no path)', () => {
    assert.ok(parses(PageIdPreviewRequestSchema, { page_id: 'p' }));
    assert.ok(!parses(PageIdPreviewRequestSchema, { page_id: 'p', new_path: '/x' }));
    assert.ok(!parses(PageIdPreviewRequestSchema, {}));
  });

  it('M-5: the preview shape: non-negative integer counts, a null token for legacy, closed effect and reason values', () => {
    assert.ok(parses(MovePreviewSchema, preview));
    assert.ok(
      parses(MovePreviewSchema, {
        mode: 'legacy',
        sameScope: true,
        visiblePageCount: 2,
        visibleAnchorCount: 0,
        canExecute: true,
        allowedStrategies: [],
        previewToken: null,
        effects: [],
        confirmation: {},
      }),
    );
    assert.ok(!parses(MovePreviewSchema, { ...preview, visiblePageCount: -1 }));
    assert.ok(!parses(MovePreviewSchema, { ...preview, visibleAnchorCount: 1.5 }));
    assert.ok(!parses(MovePreviewSchema, { ...preview, effects: [{ kind: 'other', visiblePageCount: 0 }] }));
    assert.ok(!parses(MovePreviewSchema, { ...preview, confirmation: { scopeEffect: { digest: 'x', pageIds: ['p'] } } }));
    assert.ok(!parses(MovePreviewSchema, { ...preview, pages: ['/hidden'] }));
    assert.ok(parses(MovePreviewSchema, { ...preview, confirmation: { destructive: { digest: 'd', reason: 'root-everyone-lowered' } } }));
  });

  it('E-6: every conflict carries its fixed message; only the two confirmations carry exactly their details', () => {
    assert.ok(parses(PreviewStaleErrorSchema, STALE));
    assert.ok(!parses(PreviewStaleErrorSchema, conflict('PREVIEW_STALE', 'stale')));
    assert.ok(!parses(PolicyChoiceRequiredErrorSchema, { error: { ...CHOICE.error, details: { pageId: 'x' } } }));
    assert.ok(parses(HierarchyConfirmationRequiredErrorSchema, SCOPE));
    assert.ok(!parses(HierarchyConfirmationRequiredErrorSchema, conflict('HIERARCHY_CONFIRMATION_REQUIRED', 'Hierarchy confirmation is required')));
    assert.ok(
      !parses(
        HierarchyConfirmationRequiredErrorSchema,
        conflict('HIERARCHY_CONFIRMATION_REQUIRED', 'Hierarchy confirmation is required', { digest: 'x', path: '/p' }),
      ),
    );
    assert.ok(parses(HierarchyDestructiveConfirmationRequiredErrorSchema, DESTRUCTIVE));
    assert.ok(
      !parses(
        HierarchyDestructiveConfirmationRequiredErrorSchema,
        conflict('DESTRUCTIVE_CONFIRMATION_REQUIRED', 'Destructive confirmation is required', { digest: 'x' }),
      ),
    );
    assert.ok(parses(HierarchyPendingResponseSchema, { outcome: 'pending', operationId: 'op' }));
    assert.ok(!parses(HierarchyPendingResponseSchema, { outcome: 'pending', operationId: 'op', pageId: 'p' }));
  });

  it('E-7: the three previews answer the preview shape, 400/401/403/404/500 and only the before-operation 409s', () => {
    for (const route of [movePagePreviewRoute, trashPagePreviewRoute, restorePagePreviewRoute]) {
      assert.equal(route.method, 'post');
      for (const status of ['200', '400', '401', '403', '404', '409', '500']) assert.ok(status in route.responses, `${route.path} is missing ${status}`);
      assert.ok(!('202' in route.responses), `${route.path} must not answer 202`);
      assert.ok(parses(schemaOf(route, '200'), preview));
      assert.ok(parses(schemaOf(route, '409'), BUSY));
      assert.ok(parses(schemaOf(route, '409'), UNUSABLE));
      assert.ok(!parses(schemaOf(route, '409'), STALE));
      assert.ok(parses(schemaOf(route, '403'), conflict('PAGE_NOT_GRANTED', 'Page is not granted for the user')));
      assert.ok(parses(schemaOf(route, '403'), conflict('INSUFFICIENT_SCOPE', 'Insufficient scope')));
      assert.ok(parses(schemaOf(route, '400'), conflict('VALIDATION_ERROR', 'Request validation failed')));
    }
    assert.deepEqual(
      [movePagePreviewRoute.path, trashPagePreviewRoute.path, restorePagePreviewRoute.path],
      ['/pages/move-preview', '/pages/trash-preview', '/pages/restore-preview'],
    );
  });

  it('E-7: rename keeps its 409s and adds M; a subtree move adds M and the in-progress 409; both answer 202', () => {
    const rename = schemaOf(renamePageRoute, '409');
    for (const body of [REVISION, KEY, MOVING, BUSY, UNUSABLE, IDENTITY, STALE, SCOPE, CHOICE, DESTRUCTIVE])
      assert.ok(parses(rename, body), JSON.stringify(body));
    assert.ok(!parses(rename, IN_USE));
    const subtree = schemaOf(renameSubtreeRoute, '409');
    for (const body of [KEY, MOVING, BUSY, UNUSABLE, IDENTITY, STALE, SCOPE, CHOICE, DESTRUCTIVE]) assert.ok(parses(subtree, body), JSON.stringify(body));
    for (const route of [renamePageRoute, renameSubtreeRoute]) {
      for (const status of ['200', '202', '400', '401', '403', '404', '409', '500']) assert.ok(status in route.responses, `${route.path} is missing ${status}`);
      assert.ok(parses(schemaOf(route, '202'), { outcome: 'pending', operationId: 'op' }));
    }
  });

  it('E-7: trash and restore add L; a hard delete adds X and POLICY_IN_USE; every execute answers 202 and 500', () => {
    const remove = schemaOf(deletePageRoute, '409');
    for (const body of [REVISION, KEY, MOVING, BUSY, UNUSABLE, IDENTITY, STALE, SCOPE, IN_USE]) assert.ok(parses(remove, body), JSON.stringify(body));
    const restore = schemaOf(revertDeletedPageRoute, '409');
    for (const body of [KEY, MOVING, BUSY, UNUSABLE, IDENTITY, STALE, SCOPE]) assert.ok(parses(restore, body), JSON.stringify(body));
    assert.ok(!parses(restore, CHOICE));
    assert.ok(!parses(restore, IN_USE));
    for (const route of [deletePageRoute, revertDeletedPageRoute]) {
      for (const status of ['200', '202', '403', '409', '500']) assert.ok(status in route.responses, `${route.path} is missing ${status}`);
    }
  });
});

describe('listPagesRoute contract', () => {
  it('declares the path_prefix query and appliedPathPrefix response fields', () => {
    const query = listPagesRoute.request.query;
    assert.ok(query && 'shape' in query && 'path_prefix' in (query as { shape: object }).shape, 'path_prefix query missing');
    const ok = listPagesRoute.responses[200];
    const schema = 'content' in ok ? ok.content?.['application/json']?.schema : undefined;
    assert.ok(schema && 'shape' in schema && 'appliedPathPrefix' in (schema as { shape: object }).shape, 'appliedPathPrefix missing');
  });

  it('declares 400/401/403/500', () => {
    for (const status of ['400', '401', '403', '500']) {
      assert.ok(status in listPagesRoute.responses, `listPagesRoute is missing ${status}`);
    }
  });
});

describe('caller access read contracts', () => {
  const props = (route: { responses: Record<string, unknown> }, status: string): Record<string, unknown> | undefined => {
    const r = route.responses[status] as { content?: Record<string, { schema?: { shape?: Record<string, unknown> } }> };
    return r.content?.['application/json']?.schema?.shape;
  };

  it('get and list answer read schemas that require access; mutations keep the optional base', () => {
    const page = props(getPageRoute, '200')?.page as { shape: Record<string, { isOptional(): boolean }> };
    assert.equal(page.shape.access.isOptional(), false);
    // A write answers the shared page schema, where access stays optional.
    const updated = props(updatePageRoute, '200')?.page as { shape: Record<string, { isOptional(): boolean }> } | undefined;
    assert.ok(updated, 'updatePageRoute 200 carries a page schema');
    assert.ok(updated.shape.access, 'the mutation page schema declares access');
    assert.equal(updated.shape.access.isOptional(), true);
  });

  it('children keeps its existing 200 and 401 only', () => {
    assert.deepEqual(Object.keys(listPageChildrenRoute.responses).sort(), ['200', '401']);
  });
});

describe('write refusal 403 union (feature-rbac-write-refusal-reasons)', () => {
  const forbidden = (route: typeof updatePageRoute | typeof revertToRevisionRoute) => {
    const response = route.responses[403] as { content: { 'application/json': { schema: z.ZodTypeAny } } };
    return response.content['application/json'].schema;
  };
  const levelBody = { error: { code: 'PAGE_NOT_GRANTED', message: 'Page is not granted for the user', details: { requiredLevel: 'edit' } } };
  const scopeBody = { error: { code: 'INSUFFICIENT_SCOPE', message: 'missing', details: { requiredScope: 'pages:write' } } };

  for (const [name, route] of [
    ['updatePageRoute', updatePageRoute],
    ['revertToRevisionRoute', revertToRevisionRoute],
  ] as const) {
    it(`${name} accepts both the level and the scope refusal and keeps their details`, () => {
      const schema = forbidden(route);
      assert.deepEqual(schema.parse(levelBody), levelBody);
      assert.deepEqual(schema.parse(scopeBody), scopeBody);
      assert.equal(InsufficientScopeErrorSchema.safeParse(scopeBody).success, true);
    });

    it(`${name} keeps its previous statuses`, () => {
      for (const status of ['200', '400', '401', '404', '413', '422', '500']) assert.ok(status in route.responses, `${name} lost ${status}`);
    });
  }

  it('createPageRoute gains no 403', () => {
    assert.equal('403' in createPageRoute.responses, false);
  });

  it('accepts the 403 JSON examples documented in the ja and en API references', () => {
    const schema = forbidden(updatePageRoute);
    for (const lang of ['ja', 'en']) {
      const text = readFileSync(join(__dirname, '..', '..', '..', '..', 'apps', 'crowi-site', 'content', 'docs', lang, 'reference', 'api.mdx'), 'utf8');
      const codes = [...text.matchAll(/```json\n(\{ "error": \{ "code": "(?:INSUFFICIENT_SCOPE|PAGE_NOT_GRANTED)".*)\n```/g)].map((m) => JSON.parse(m[1]));
      assert.deepEqual(codes.map((c) => c.error.code).sort(), ['INSUFFICIENT_SCOPE', 'PAGE_NOT_GRANTED'], lang);
      for (const example of codes) assert.deepEqual(schema.parse(example), example);
    }
  });
});
