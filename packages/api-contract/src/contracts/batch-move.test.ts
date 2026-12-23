/**
 * Pure-data assertions over the batch move contract: the schemas refuse unknown fields, the entry count and source
 * form are left to the planner, and the three routes are declared.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BATCH_MOVE_CONFLICT_CODES,
  BATCH_MOVE_CONFLICT_MESSAGES,
  BatchMoveEntrySchema,
  BatchMoveExecuteRequestSchema,
  BatchMovePendingSchema,
  BatchMovePreviewRequestSchema,
  BatchMovePreviewSchema,
  BatchMoveStatusSchema,
} from '../schemas/page';
import { batchMoveRoutes, pageRoutes } from './page';

const parses = (schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown): boolean => schema.safeParse(value).success;

const entry = { from_path: '/a', to_path: '/b' };

describe('batch move schemas', () => {
  it('refuses unknown fields in the entry and in both request bodies', () => {
    assert.ok(parses(BatchMoveEntrySchema, { ...entry, include_descendants: true, create_redirect: true }));
    assert.ok(!parses(BatchMoveEntrySchema, { ...entry, strategy: 'adopt-destination' }));
    assert.ok(parses(BatchMovePreviewRequestSchema, { moves: [entry] }));
    assert.ok(!parses(BatchMovePreviewRequestSchema, { moves: [entry], strategy: 'x' }));
    assert.ok(parses(BatchMoveExecuteRequestSchema, { moves: [entry], previewToken: 't' }));
    assert.ok(!parses(BatchMoveExecuteRequestSchema, { moves: [entry] }));
    assert.ok(!parses(BatchMoveExecuteRequestSchema, { moves: [entry], previewToken: 't', confirmation: {} }));
  });

  it('leaves the entry count and the source form to the planner', () => {
    assert.ok(parses(BatchMovePreviewRequestSchema, { moves: [] }));
    assert.ok(parses(BatchMoveEntrySchema, { to_path: '/b' }));
    assert.ok(parses(BatchMoveEntrySchema, { page_id: 'x', from_path: '/a', to_path: '/b' }));
  });

  it('gives every conflict code one fixed message', () => {
    assert.deepEqual([...BATCH_MOVE_CONFLICT_CODES], Object.keys(BATCH_MOVE_CONFLICT_MESSAGES));
    assert.equal(
      BATCH_MOVE_CONFLICT_MESSAGES.BATCH_MOVE_ACCESS_CHANGE,
      'This move would change who can read or edit a page. Move this entry on its own with the single-page move, which previews the access change.',
    );
  });

  it('pins the pending, preview and status shapes', () => {
    assert.ok(parses(BatchMovePendingSchema, { outcome: 'pending', operationId: 'op', retryAt: null }));
    assert.ok(!parses(BatchMovePendingSchema, { outcome: 'pending', operationId: 'op' }));
    const preview = {
      notice: 'n',
      canExecute: true,
      previewToken: 'v1.x',
      accessChange: 'none',
      limits: { maxEntries: 500, maxPages: 500, entries: 1, pages: 1 },
      entries: [],
      conflicts: [],
    };
    assert.ok(parses(BatchMovePreviewSchema, preview));
    assert.ok(!parses(BatchMovePreviewSchema, { ...preview, accessChange: 'widened' }));
    assert.ok(!parses(BatchMovePreviewSchema, { ...preview, pageIds: [] }));
    assert.ok(
      parses(BatchMoveStatusSchema, {
        operationId: 'op',
        state: 'pending',
        counts: { entries: 1, pages: 1, sealed: 1, moved: 0, released: 0, redirects: 0 },
        blocked: { code: 'busy' },
        resumable: true,
        undoable: false,
      }),
    );
  });
});

describe('batch move routes', () => {
  it('declares preview, execute and status outside pageRoutes', () => {
    const { batchMovePreviewRoute, batchMoveExecuteRoute, batchMoveStatusRoute } = batchMoveRoutes;
    assert.deepEqual(
      [batchMovePreviewRoute, batchMoveExecuteRoute, batchMoveStatusRoute].map((route) => `${route.method} ${route.path}`),
      ['post /pages/batch-moves/preview', 'post /pages/batch-moves', 'get /pages/batch-moves/{operationId}'],
    );
    assert.ok(!('batchMovePreviewRoute' in pageRoutes));
    for (const status of ['200', '400', '401', '403', '409', '500']) assert.ok(status in batchMovePreviewRoute.responses, `preview is missing ${status}`);
    for (const status of ['200', '202', '400', '401', '403', '404', '409', '500'])
      assert.ok(status in batchMoveExecuteRoute.responses, `execute is missing ${status}`);
    for (const status of ['200', '401', '403', '404', '500']) assert.ok(status in batchMoveStatusRoute.responses, `status is missing ${status}`);
  });
});
