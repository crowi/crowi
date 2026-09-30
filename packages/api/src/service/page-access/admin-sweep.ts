import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { isRecord } from 'src/models/authorization-model-support';
import { isLowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import {
  type AuthorizationOperationDispatcher,
  AuthorizationSweepCursorError,
  type AuthorizationSweepCursorV1,
  type AuthorizationSweepResult,
  type SweepStageCursor,
  sweepAuthorizationOperations,
  validateSweepCursor,
} from './authorization-operations';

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

export type AuthorizationSweepWireReport = Omit<AuthorizationSweepResult, 'nextCursor'> & { nextCursor: AuthorizationSweepWireCursor | null };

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
  input: { cursor?: unknown; batchSize?: number } = {},
): Promise<AuthorizationSweepWireReport> {
  const cursor = input.cursor === undefined || input.cursor === null ? undefined : decodeAuthorizationSweepCursor(input.cursor);
  const result = await sweepAuthorizationOperations(crowi, dispatcher, { cursor, batchSize: input.batchSize });
  return { ...result, nextCursor: result.nextCursor ? encodeAuthorizationSweepCursor(result.nextCursor) : null };
}
