/**
 * Test support for the reverse table of a batch move: Pages inserted by the hundred, and a finished batch written
 * straight into its rows, so a case can start from any shape without running a large move.
 */
import type { Types } from 'mongoose';
import { BATCH_MOVE_COMMAND } from 'src/service/page-access/batch-move-operations';
import { collectionOf, newId } from './authorization-fixtures';

/** Rows with no content Revision: enough to move and to read, and quick to make by the thousand. */
export async function bulkPages(
  paths: readonly string[],
  options: { creator: Types.ObjectId; policyId: Types.ObjectId; createdAt?: Date | null; fields?: Record<string, unknown> },
): Promise<Types.ObjectId[]> {
  const { creator, policyId, createdAt = new Date(), fields = {} } = options;
  const rows = paths.map((path) => ({
    _id: newId(),
    path,
    status: 'published',
    grant: 1,
    redirectTo: null,
    creator,
    grantedUsers: [creator],
    accessGeneration: 1,
    effectiveAccessPolicyId: policyId,
    authorizationPath: path,
    ...(createdAt ? { createdAt, updatedAt: createdAt } : {}),
    ...fields,
  }));
  await collectionOf('pages').insertMany(rows);
  return rows.map((row) => row._id);
}

export interface FabricatedMover {
  pageId: Types.ObjectId;
  fromPath: string;
  toPath: string;
  status?: 'planned' | 'moved' | 'released';
}

export interface FabricatedEntry {
  fromPath: string;
  toPath: string;
  includeDescendants: boolean;
  movers: readonly FabricatedMover[];
}

export async function fabricateBatch(input: {
  actorId: Types.ObjectId;
  state?: 'pending' | 'succeeded' | 'failed';
  command?: string;
  createdAt?: Date;
  entries: readonly FabricatedEntry[];
}): Promise<string> {
  const id = newId();
  await collectionOf('authorizationoperations').insertOne({
    _id: id,
    kind: 'page-transition',
    state: input.state ?? 'succeeded',
    actorKey: input.actorId.toHexString(),
    command: input.command ?? BATCH_MOVE_COMMAND,
    idempotencyKey: `fabricated-${id.toHexString()}`,
    intent: {},
    createdAt: input.createdAt ?? new Date(),
  });
  await collectionOf('batch_move_entries' as never).insertMany(
    input.entries.map(({ movers: _movers, ...entry }, index) => ({ batchId: id, index, sourcePageId: null, createRedirect: false, pageCount: 0, ...entry })),
  );
  const rows = input.entries.flatMap((entry, entryIndex) =>
    entry.movers.map((mover) => ({
      batchId: id,
      pageId: mover.pageId,
      entryIndex,
      role: 'mover',
      subtree: entry.includeDescendants,
      fromPath: mover.fromPath,
      toPath: mover.toPath,
      status: mover.status ?? 'released',
      visible: true,
    })),
  );
  if (rows.length > 0) await collectionOf('batch_move_pages' as never).insertMany(rows);
  return id.toHexString();
}
