/**
 * Response and request-parsing helpers shared by the admin authorization handlers (`admin.roles`,
 * `admin.access`): the error envelope and its public codes, the operation-outcome mapping, and the
 * idempotency-key / page / id readers.
 */
import type { Context } from 'hono';
import { Types } from 'mongoose';

import { SnapshotIntegrityError } from 'src/models/authorization-model-support';
import { isLowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import type { AdminFailureDetails, AdminOperationContext, AdminOperationOutcome } from 'src/service/page-access/admin-operations';
import type { AuthorizationOperationDispatcher } from 'src/service/page-access/authorization-operations';
import { EXTERNAL_SYNC_KEY_PREFIX } from 'src/service/page-access/external-role-sync';
import type { createLogger } from 'src/util/logger';

import type { CrowiHonoBindings } from '../../app';
import { INTERNAL_ERROR_BODY } from './errors';

const LIST_LIMIT_DEFAULT = 100;
const LIST_LIMIT_MAX = 200;
const IDEMPOTENCY_KEY_MAX = 256;

type HttpStatus = 200 | 201 | 202 | 400 | 404 | 409 | 500;

/** One response for the typed routes: the body and status are the contract's, chosen at run time. */
export const reply = (c: Context, body: unknown, status: HttpStatus): never => c.json(body as never, status as never) as never;

const MESSAGES: Record<string, string> = {
  VALIDATION_ERROR: 'Request validation failed',
  NOT_FOUND: 'Not found',
  ROLE_NAME_TAKEN: 'A Role with this name already exists',
  ROLE_LIMIT_EXCEEDED: 'Role limit exceeded',
  ROLE_IDENTITY_STALE: 'The Role was renamed since it was read',
  ROLE_PROTECTED: 'This Role is protected',
  ROLE_INACTIVE: 'This Role is inactive',
  ROLE_IN_USE: 'This Role is still in use',
  ROLE_IMPLICIT: 'Every user is implicitly a member of this Role',
  ACTOR_GENERATION_STALE: 'The user changed since it was read',
  NOT_A_MEMBER: 'The user is not a member of this Role',
  ALREADY_A_MEMBER: 'The user is already a member of this Role',
  DESTRUCTIVE_CONFIRMATION_REQUIRED: 'This change needs a destructive confirmation',
  POLICY_REVISION_STALE: 'The policy changed since it was read',
  POLICY_SNAPSHOT_CONFLICT: 'The policy snapshot conflicts with another write',
  POLICY_SNAPSHOT_INVALID: 'The policy snapshot is invalid',
  POLICY_UNUSABLE: 'A policy this change depends on cannot be verified',
  POLICY_SCOPE_MISMATCH: 'A policy scope is corrupt',
  AUTHORIZATION_OPERATION_IN_PROGRESS: 'Another change to this item is still in progress',
  IDEMPOTENCY_KEY_CONFLICT: 'This Idempotency-Key was already used for a different request',
  EXTERNAL_KEY_STALE: 'The external key changed since it was read',
  EXTERNAL_KEY_TAKEN: 'The external key belongs to another Role',
  ROLE_OWNED: 'The members of this Role are managed by an external provider',
  ROLE_OWNERSHIP_CONFLICT: 'More than one external provider is mapped to this Role',
  EXTERNAL_KEY_OWNER_CONFLICT: 'This Role is already mapped to another role-syncing provider',
  MAPPING_CONFIRMATION_REQUIRED: 'Mapping this Role to the provider needs a confirmation',
  MAPPING_CONFIRMATION_STALE: 'The Role changed since the mapping was confirmed',
  ROOT_PAGE_FOLLOWS_DEFAULT: 'The top page follows the wiki-wide default and cannot hold its own policy',
  CONFLICT: 'The change could not be applied',
};

/** The public code of a stored lowercase failure code. Anything this surface does not name is a generic conflict. */
export function publicCodeOf(code: string): string {
  if (code === 'stale-prepared') return 'POLICY_REVISION_STALE';
  // A Page in the change's region cannot be verified. (`region-busy`, another change in the way, is a plain conflict.)
  if (code === 'region-unusable') return 'POLICY_UNUSABLE';
  const upper = code.toUpperCase().replace(/-/g, '_');
  return upper in MESSAGES ? upper : 'CONFLICT';
}

export const errorBody = (code: string, extra: { operationId?: string; retryAt?: string; details?: Record<string, unknown> } = {}) => ({
  error: { code, message: MESSAGES[code] ?? MESSAGES.CONFLICT, ...extra },
});

export const validationError = (c: Context, fields: readonly string[], details: Record<string, unknown> = {}): never =>
  reply(
    c,
    errorBody('VALIDATION_ERROR', { details: { fieldErrors: Object.fromEntries(fields.map((f) => [f, ['invalid']])), formErrors: [], ...details } }),
    400,
  );

export const internalError = (c: Context): never => reply(c, INTERNAL_ERROR_BODY, 500);

/** Run an admin read or mutation, turning any unexpected failure into a redacted 500. */
export const createAdminGuard =
  (log: () => ReturnType<typeof createLogger>, message: string) =>
  async (c: Context, run: () => Promise<never>): Promise<never> => {
    try {
      return await run();
    } catch (err) {
      log().warn(message, { errorName: err instanceof Error ? err.name : 'unknown' });
      return internalError(c);
    }
  };

export const isScopeMismatch = (err: unknown): boolean => err instanceof SnapshotIntegrityError && err.code === 'scope-mismatch';

export const scopeMismatch = (c: Context, where: { scope: string } | { roleId: string }): never =>
  reply(c, errorBody('POLICY_SCOPE_MISMATCH', { details: { integrityCode: 'scope-mismatch', ...where } }), 409);

export const nextIdOf = (next: Types.ObjectId | null | undefined): string | null => (next ? objectIdHex(next) : null);

/** Map an operation outcome to its response. A first refusal keeps its details; a replayed one is its code alone. */
export function respondToOperation(c: Context, outcome: AdminOperationOutcome): never {
  switch (outcome.kind) {
    case 'succeeded':
      return reply(c, outcome.response.body, outcome.response.status);
    case 'pending':
      return reply(c, { operationId: outcome.operationId, outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' }, 202);
    case 'busy':
      return reply(c, errorBody('AUTHORIZATION_OPERATION_IN_PROGRESS', { operationId: outcome.operationId, retryAt: outcome.retryAt }), 409);
    case 'idempotency-conflict':
      return reply(c, errorBody('IDEMPOTENCY_KEY_CONFLICT'), 409);
    case 'invalid-request':
      return reply(c, errorBody('VALIDATION_ERROR'), 400);
    case 'internal-error':
      return internalError(c);
    case 'failed': {
      const code = publicCodeOf(outcome.code);
      if (outcome.replay) return reply(c, errorBody(code), 409);
      const details = outcome.details as (AdminFailureDetails & Record<string, unknown>) | undefined;
      // A refusal because another pending change holds the item names this request's own operation.
      const extra = {
        ...(details && Object.keys(details).length > 0 ? { details } : {}),
        ...(code === 'AUTHORIZATION_OPERATION_IN_PROGRESS' && outcome.operationId ? { operationId: outcome.operationId } : {}),
      };
      if (code === 'VALIDATION_ERROR') return reply(c, errorBody(code, extra), 400);
      if (code === 'NOT_FOUND') return reply(c, errorBody(code, extra), 404);
      return reply(c, errorBody(code, extra), 409);
    }
  }
}

const hasControlCharacter = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

/** The execution key of an approved permission-change plan lives in this namespace; a raw request never gets to use it. */
export const PLAN_EXECUTION_KEY_PREFIX = 'accessplan_';

/** The request's idempotency key: 1..256 characters without control characters and outside the plan and role-sync namespaces, or `null`. */
export function readIdempotencyKey(c: Context): string | null {
  const key = c.req.header('idempotency-key');
  if (typeof key !== 'string' || key.length === 0 || key.length > IDEMPOTENCY_KEY_MAX || hasControlCharacter(key)) return null;
  if (key.startsWith(PLAN_EXECUTION_KEY_PREFIX) || key.startsWith(EXTERNAL_SYNC_KEY_PREFIX)) return null;
  return key;
}

/** A page size in `[1, 200]`, defaulting to 100; `null` when out of range. */
export function readLimit(raw: number | undefined): number | null {
  if (raw === undefined) return LIST_LIMIT_DEFAULT;
  return Number.isInteger(raw) && raw >= 1 && raw <= LIST_LIMIT_MAX ? raw : null;
}

export const readObjectId = (raw: unknown): Types.ObjectId | null => (isLowercaseObjectIdHex(raw) ? new Types.ObjectId(raw) : null);

/** A list query's page: `limit` is `null` when out of range, `after` is `null` when present but not an id. */
export const readPageQuery = (query: { limit?: number; after?: string }) => ({
  limit: readLimit(query.limit),
  after: query.after === undefined ? undefined : readObjectId(query.after),
});

/** The names of the parsed inputs whose value is `null` — the ones that failed to parse — in the order given. */
export const invalidFieldNames = (fields: Record<string, unknown>): string[] =>
  Object.entries(fields).flatMap(([name, value]) => (value === null ? [name] : []));

/** The operation context of an admin mutation: the acting admin and the request's idempotency key. */
export const adminOperationContext = (
  c: Context<CrowiHonoBindings>,
  dispatcher: AuthorizationOperationDispatcher,
  idempotencyKey: string,
): AdminOperationContext => ({
  dispatcher,
  actorId: c.get('user')._id as Types.ObjectId,
  idempotencyKey,
});
