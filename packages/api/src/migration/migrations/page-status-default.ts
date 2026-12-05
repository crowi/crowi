import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { STATUS_PUBLISHED } from 'src/models/page';
import { acquirePageWriteSite } from 'src/models/page-write-site';

import { defineMigration } from '../types';

/**
 * RFC-0008 §10.1 — `page-status-default` (boot layer).
 *
 * Ported from the former standalone `runPageStatusMigration`
 * (`src/util/page-status-migration.ts`). RFC-0004 introduced a first-class
 * `Page.status` field; pages created before it read back as `null`. This
 * boot migration backfills `status='published'` onto every such legacy row.
 *
 * Why: `Page.isPublished()` already treats `null` as published for
 * back-compat, but the query-level `$or` filters and the collab draft gate
 * are clearer — and future-proof against a stricter `required: true` — when
 * every row carries an explicit value.
 *
 * Behaviour:
 *   - `{ status: null }` matches both an explicit `null` and a missing field
 *     in MongoDB query semantics, so a single condition covers every legacy
 *     shape.
 *   - Idempotent: each write matches only a row still unset, so a second run
 *     touches nothing.
 *   - Pages already `published` / `draft` / `deleted` / `deprecated` / `wip`
 *     are left exactly as they are — in particular this never rewrites a
 *     `draft` back to `published`, which would violate the one-way
 *     transition rule.
 *   - Each row is written by itself through the migration's own Page write
 *     site, pinned to the unset status as stored, both transition markers
 *     null and a published (or absent) creation receipt. It runs at boot,
 *     where the Page view may already be closed. A prepared or cancelled
 *     creation is never published by it.
 */

const writer = acquirePageWriteSite('migration/migrations/page-status-default.ts#pageStatusDefault');

const BATCH = 100;

/** A row this migration may publish: status unset, no transition in flight, and no creation that is not yet (or never) published. */
const TARGET_FILTER = {
  status: null,
  accessPolicyTransition: null,
  historyTransition: null,
  $or: [{ creationReceipt: { $exists: false } }, { creationReceipt: null }, { 'creationReceipt.state': 'published' }],
};

/** Rows with an unset status this migration leaves alone: in a transition or a prepared, cancelled or malformed creation. */
const BLOCKED_FILTER = { status: null, $nor: [TARGET_FILTER] };

type TargetRow = { _id: Types.ObjectId; status?: unknown; creationReceipt?: unknown };

async function nextTargets(crowi: Crowi, after: Types.ObjectId | null): Promise<TargetRow[]> {
  const filter = after ? { $and: [TARGET_FILTER, { _id: { $gt: after } }] } : TARGET_FILTER;
  return crowi
    .model('Page')
    .collection.find(filter, { projection: { _id: 1, status: 1, creationReceipt: 1 }, readPreference: 'primary' })
    .sort({ _id: 1 })
    .limit(BATCH)
    .toArray() as Promise<TargetRow[]>;
}

/** One row's write: the status exactly as read (absent or null), both markers null and the receipt state it was read with. */
async function publishRow(crowi: Crowi, row: TargetRow): Promise<boolean> {
  const receipt = row.creationReceipt as { state?: unknown } | null | undefined;
  const filter: Record<string, unknown> = {
    _id: row._id,
    status: Object.hasOwn(row, 'status') ? null : { $exists: false },
    accessPolicyTransition: null,
    historyTransition: null,
    ...(receipt ? { 'creationReceipt.state': 'published' } : { $or: [{ creationReceipt: { $exists: false } }, { creationReceipt: null }] }),
  };
  const result = await writer.updateOne(crowi, filter, { $set: { status: STATUS_PUBLISHED } });
  return result.modifiedCount === 1;
}

export const pageStatusDefault = defineMigration({
  id: 'page-status-default',
  fromVersion: '1.x',
  toVersion: '2.0',
  layer: 'boot',
  description: 'Backfill page.status (RFC-0004)',

  /** Pending iff a row this migration would publish is left. `status` is indexed, so the probe stays index-backed. */
  isPending: async (ctx) => {
    const legacy = await ctx.crowi.model('Page').collection.findOne(TARGET_FILTER, { projection: { _id: 1 }, readPreference: 'primary' });
    return legacy != null;
  },

  /** `plan` detail: the rows that would be published and the unset rows it leaves for their owners. */
  detect: async (ctx) => {
    const pages = ctx.crowi.model('Page').collection;
    const remaining = await pages.countDocuments(TARGET_FILTER);
    const blocked = await pages.countDocuments(BLOCKED_FILTER);
    return {
      summary: `${remaining} legacy page row(s) without status${blocked > 0 ? `; ${blocked} left for their transition or creation owner` : ''}`,
      counts: { remaining, blocked },
    };
  },

  stages: [
    {
      name: 'backfill-status',
      fn: async (ctx) => {
        if (ctx.dryRun) {
          return { name: 'backfill-status', transformed: 0 };
        }
        let modified = 0;
        let after: Types.ObjectId | null = null;
        for (;;) {
          const rows = await nextTargets(ctx.crowi, after);
          if (rows.length === 0) break;
          for (const row of rows) if (await publishRow(ctx.crowi, row)) modified += 1;
          after = rows[rows.length - 1]._id;
        }
        if (modified > 0) {
          ctx.logger.info(`page-status-default: backfilled status='published' on ${modified} legacy page row(s)`);
        }
        return { name: 'backfill-status', transformed: modified };
      },
    },
  ],
});
