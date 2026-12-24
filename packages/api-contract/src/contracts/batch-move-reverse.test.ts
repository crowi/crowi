/**
 * Pure-data assertions over the reverse mapping table contract: the route, the strict response shape, the table's
 * rows being ordinary batch entries, and the fixed sentences.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BATCH_MOVE_MAX_ENTRIES,
  BATCH_MOVE_REVERSE_MESSAGES,
  BATCH_MOVE_REVERSE_NOTICE,
  BatchMoveEntrySchema,
  BatchMoveNotFinishedErrorSchema,
  BatchMoveReverseEntrySchema,
  BatchMoveReverseSchema,
} from '../schemas/page';
import { batchMoveRoutes } from './page';

const parses = (schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown): boolean => schema.safeParse(value).success;

const move = { page_id: 'a'.repeat(24), to_path: '/a', include_descendants: false, create_redirect: false };
const entry = {
  index: 0,
  fromPath: '/a',
  toPath: '/b',
  form: 'pages',
  reason: null,
  message: null,
  moveIndexes: [0],
  remaining: 0,
  pageCount: 1,
  comesAlong: [],
  renamedInside: [],
  notReturned: [{ path: '/b/x', originalPath: '/a/x', reason: 'OWN_ACCESS_AREA' }],
};
const reverse = { operationId: 'op', notice: BATCH_MOVE_REVERSE_NOTICE, state: 'failed', moves: [move], remaining: 0, entries: [entry] };

describe('batch move reverse contract', () => {
  it('declares the route with a fixed 409 and no request body', () => {
    const route = batchMoveRoutes.batchMoveReverseRoute;
    assert.equal(route.method, 'get');
    assert.equal(route.path, '/pages/batch-moves/{operationId}/reverse');
    assert.deepEqual(Object.keys(route.responses), ['200', '401', '403', '404', '409', '500']);
  });

  it('keeps the response strict and its rows ordinary batch entries', () => {
    assert.ok(parses(BatchMoveReverseSchema, reverse));
    assert.ok(!parses(BatchMoveReverseSchema, { ...reverse, state: 'pending' }));
    assert.ok(!parses(BatchMoveReverseSchema, { ...reverse, extra: true }));
    assert.ok(!parses(BatchMoveReverseSchema, { ...reverse, moves: Array.from({ length: BATCH_MOVE_MAX_ENTRIES + 1 }, () => move) }));
    for (const row of reverse.moves) assert.ok(parses(BatchMoveEntrySchema, row));
    assert.ok(!parses(BatchMoveReverseSchema, { ...reverse, moves: [{ ...move, strategy: 'x' }] }));
    assert.ok(!parses(BatchMoveReverseEntrySchema, { ...entry, reason: 'SOMETHING' }));
    assert.ok(!parses(BatchMoveReverseEntrySchema, { ...entry, notReturned: [{ path: '/b', originalPath: '/a', reason: 'UNKNOWN' }] }));
  });

  it('pins the fixed sentences', () => {
    assert.equal(BATCH_MOVE_MAX_ENTRIES, 100);
    assert.deepEqual(Object.keys(BATCH_MOVE_REVERSE_MESSAGES), ['TOP_PAGE_NOT_THERE', 'OTHER_PAGES_INSIDE', 'RETURNS_BELOW_ITSELF', 'NOTHING_TO_RETURN']);
    assert.equal(
      BATCH_MOVE_REVERSE_MESSAGES.OTHER_PAGES_INSIDE,
      'Other pages, possibly including pages you cannot see, are also under the new path, so only the pages this batch moved are returned, one by one. Everything else stays.',
    );
    assert.ok(BATCH_MOVE_REVERSE_NOTICE.startsWith('Pages that no longer exist or that you cannot see are not listed here.'));
    assert.ok(
      parses(BatchMoveNotFinishedErrorSchema, {
        error: {
          code: 'BATCH_MOVE_NOT_FINISHED',
          message:
            'This batch has not finished yet. Continue it with the same request and Idempotency-Key, or ask an administrator to repair it, then try again.',
        },
      }),
    );
  });
});
