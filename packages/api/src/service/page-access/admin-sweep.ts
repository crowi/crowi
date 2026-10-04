import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { isRecord } from 'src/models/authorization-model-support';
import { isLowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { drainPageSearchWork } from '../page-search-work';
import {
  type AuthorizationOperationDispatcher,
  AuthorizationSweepCursorError,
  type AuthorizationSweepCursorV1,
  type AuthorizationSweepResult,
  type SweepStageCursor,
  sweepAuthorizationOperations,
  validateSweepCursor,
} from './authorization-operations';
import { type CreationSweepIssue, sweepHierarchyCreations } from './hierarchy-creation';
import { finalizeTerminalGateHolder } from './pointer-operation';

/**
 * The administrator's explicit sweep over the existing authorization sweep, and the wire form of its cursor.
 * It creates no operation of its own: each operation it resumes keeps its own identity, audit and result.
 */

/** The cursor on the wire: the same shape as the sweep's, with the marker and revision ids spelled as lowercase hex. */
export type AuthorizationSweepWireCursor = {
  version: 1;
  operations: SweepStageCursor<{ until: string; id: string }>;
  markers: SweepStageCursor<{ operationId: string; pageId: string }>;
  revisions: SweepStageCursor<{ pageId: string; revisionId: string }>;
};

/** The cursor of one of the sweep's own batches: done, or where to continue (`null` from the start). */
export type SweepBatchWireCursor = { done: true } | { done: false; after: string | null };

export type AuthorizationSweepWireReport = Omit<AuthorizationSweepResult, 'nextCursor'> & {
  nextCursor: AuthorizationSweepWireCursor | null;
  creations: { published: number; issues: CreationSweepIssue[]; nextCursor: SweepBatchWireCursor };
  searchWork: { processed: number; failures: { pageId: string; reason: string }[]; nextCursor: SweepBatchWireCursor };
};

/** Read a batch cursor off the wire; an absent one starts from the beginning. */
function decodeBatchCursor(value: unknown): { done: true } | { done: false; after: Types.ObjectId | null } {
  if (value === undefined || value === null) return { done: false, after: null };
  if (!isRecord(value)) throw new AuthorizationSweepCursorError();
  if (value.done === true && Object.keys(value).length === 1) return { done: true };
  if (value.done !== false) throw new AuthorizationSweepCursorError();
  if (value.after === null) return { done: false, after: null };
  if (!isLowercaseObjectIdHex(value.after)) throw new AuthorizationSweepCursorError();
  return { done: false, after: new Types.ObjectId(value.after) };
}

const encodeBatchCursor = (next: Types.ObjectId | null): SweepBatchWireCursor => (next ? { done: false, after: objectIdHex(next) } : { done: true });

function encodeStage<T, U>(stage: SweepStageCursor<T>, encode: (after: T) => U): SweepStageCursor<U> {
  if (stage.done) return { done: true };
  return { done: false, after: stage.after === null ? null : encode(stage.after) };
}

export function encodeAuthorizationSweepCursor(cursor: AuthorizationSweepCursorV1): AuthorizationSweepWireCursor {
  return {
    version: 1,
    // The operations stage already travels as an ISO time and a hex id; it passes through unchanged.
    operations: encodeStage(cursor.operations, (after) => ({ until: after.until, id: after.id })),
    markers: encodeStage(cursor.markers, (after) => ({ operationId: objectIdHex(after.operationId), pageId: objectIdHex(after.pageId) })),
    revisions: encodeStage(cursor.revisions, (after) => ({ pageId: objectIdHex(after.pageId), revisionId: objectIdHex(after.revisionId) })),
  };
}

function decodeIdStage<K extends string>(value: unknown, keys: readonly [K, K]): unknown {
  if (!isRecord(value) || value.done !== false || value.after === null || !isRecord(value.after)) return value;
  const after = value.after;
  const decoded: Record<string, unknown> = {};
  for (const key of keys) {
    const raw = after[key];
    if (!isLowercaseObjectIdHex(raw)) throw new AuthorizationSweepCursorError();
    decoded[key] = new Types.ObjectId(raw);
  }
  if (Object.keys(after).length !== keys.length) throw new AuthorizationSweepCursorError();
  return { done: false, after: decoded };
}

/**
 * Restore a wire cursor to the sweep's own cursor: marker and revision ids become ObjectIds again, and the
 * operations stage is left as its ISO string and hex id. The result goes through the sweep's own validator,
 * so an unknown version or a malformed stage is refused before anything runs.
 */
export function decodeAuthorizationSweepCursor(wire: unknown): AuthorizationSweepCursorV1 {
  if (!isRecord(wire) || wire.version !== 1) throw new AuthorizationSweepCursorError();
  if (Object.keys(wire).sort().join() !== 'markers,operations,revisions,version') throw new AuthorizationSweepCursorError();
  return validateSweepCursor({
    version: 1,
    operations: wire.operations,
    markers: decodeIdStage(wire.markers, ['operationId', 'pageId']),
    revisions: decodeIdStage(wire.revisions, ['pageId', 'revisionId']),
  });
}

/**
 * Run the existing sweep once with the admin dispatcher. Its counts are the sweep's own: `completed` includes
 * operations that ended as failures and terminal markers it released, so it never means "everything is fixed".
 */
export async function runAdminAuthorizationSweep(
  crowi: Crowi,
  dispatcher: AuthorizationOperationDispatcher,
  input: { cursor?: unknown; batchSize?: number; creationCursor?: unknown; searchWorkCursor?: unknown } = {},
): Promise<AuthorizationSweepWireReport> {
  const cursor = input.cursor === undefined || input.cursor === null ? undefined : decodeAuthorizationSweepCursor(input.cursor);
  const creationCursor = decodeBatchCursor(input.creationCursor);
  const searchWorkCursor = decodeBatchCursor(input.searchWorkCursor);
  const result = await sweepAuthorizationOperations(crowi, dispatcher, { cursor, batchSize: input.batchSize });
  // A gate its holder still names after the holder became terminal is handed back once what it owed holds (O-6).
  await finalizeTerminalGateHolder(crowi);

  // The creations and the search work keep their own cursors: a creation marker is never handed to the generic
  // marker repair, and a held search owner is never released here.
  const creations: AuthorizationSweepWireReport['creations'] = { published: 0, issues: [], nextCursor: { done: true } };
  if (!creationCursor.done) {
    const batch = await sweepHierarchyCreations(crowi, { after: creationCursor.after, limit: input.batchSize });
    Object.assign(creations, { published: batch.published, issues: batch.issues, nextCursor: encodeBatchCursor(batch.next) });
  }
  const searchWork: AuthorizationSweepWireReport['searchWork'] = { processed: 0, failures: [], nextCursor: { done: true } };
  if (!searchWorkCursor.done) {
    const batch = await drainPageSearchWork(crowi, { after: searchWorkCursor.after, limit: input.batchSize });
    Object.assign(searchWork, { processed: batch.processed, failures: batch.failures, nextCursor: encodeBatchCursor(batch.next) });
  }
  return { ...result, nextCursor: result.nextCursor ? encodeAuthorizationSweepCursor(result.nextCursor) : null, creations, searchWork };
}
