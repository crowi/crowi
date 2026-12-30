import { createHash } from 'node:crypto';
import type { Types } from 'mongoose';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';

/**
 * Internals shared by the authorization model owner modules: the sanitized
 * error family, the collection/index bootstrap procedure, and the runtime
 * capability brands. It holds no Model, schema or collection handle — every
 * function takes the handle as an argument — so the owner modules keep their
 * Model objects module-private.
 */

/** Base of every error the sanctioned authorization APIs throw: none carries an identifier, a raw filter or a driver message. */
export class AuthorizationModelError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** A driver failure mapped to a module-scoped error that names the module only. */
export class AuthorizationModelOperationalError extends AuthorizationModelError {
  readonly module: string;

  constructor(moduleName: string) {
    super('operation-failed', `authorization model operation failed in ${moduleName}`);
    this.module = moduleName;
  }
}

/** Input rejected before any query is issued. */
export class AuthorizationModelValidationError extends AuthorizationModelError {
  readonly module: string;

  constructor(moduleName: string, reason: string) {
    super('validation-failed', `authorization model input rejected in ${moduleName}: ${reason}`);
    this.module = moduleName;
  }
}

export type SnapshotIntegrityCode =
  | 'null-head'
  | 'manifest-missing'
  | 'manifest-incomplete'
  | 'principal-mismatch'
  | 'count-mismatch'
  | 'digest-mismatch'
  | 'malformed-row'
  | 'scope-mismatch';

/**
 * A policy head or its snapshot failed verification. Readers throw this instead of
 * returning an empty or partial grant set: an empty set would read as "no grants",
 * and a partial one as a narrower policy, when the truth is that the state is unusable.
 * Owned by the grant module's public surface, defined here so the policy reader can raise it too.
 */
export class SnapshotIntegrityError extends AuthorizationModelError {
  constructor(code: SnapshotIntegrityCode) {
    super(code, `snapshot integrity check failed: ${code}`);
  }
}

export type AuthorizationIndexFailure = 'create-collection-failed' | 'create-indexes-failed' | 'index-missing' | 'index-option-mismatch';

/**
 * Boot-time collection/index failure. The message carries the collection, the
 * step, the Mongo error code and the names of the indexes that conflict, which
 * is what an operator needs to run the documented repair — never row data.
 */
export class AuthorizationIndexError extends AuthorizationModelError {
  readonly module: string;
  readonly collection: string;
  readonly mongoCode: number | null;
  readonly indexes: readonly string[];

  constructor(moduleName: string, collection: string, failure: AuthorizationIndexFailure, mongoCode: number | null, indexes: readonly string[]) {
    super(
      failure,
      `authorization index bootstrap failed: collection=${collection} step=${failure}${mongoCode == null ? '' : ` mongoCode=${mongoCode}`}${
        indexes.length > 0 ? ` indexes=${indexes.join(',')}` : ''
      }`,
    );
    this.module = moduleName;
    this.collection = collection;
    this.mongoCode = mongoCode;
    this.indexes = indexes;
  }
}

/** A budgeted read ran past its deadline, was aborted, or hit the driver's maxTimeMS. Carries no identifier or filter. */
export class AuthorizationReadBudgetExceededError extends AuthorizationModelError {
  constructor() {
    super('read-budget-exceeded', 'authorization read budget exceeded');
  }
}

/**
 * A read budget. `deadline` is an epoch-millisecond instant shared by every read of one evaluation;
 * `maxTimeMS` caps one query. A query that has already started is not interrupted by `signal`, only the
 * next one is refused.
 */
export interface AuthorizationReadBudget {
  deadline: number;
  signal?: AbortSignal;
  maxTimeMS: number;
}

const MONGO_MAX_TIME_MS_EXPIRED = 50;

/**
 * The server-side time cap for the next query under `budget`: refuses (throws) when the deadline has passed or the
 * signal aborted, else `min(remaining deadline, budget.maxTimeMS)` in whole milliseconds, at least 1.
 */
export function readBudgetMaxTimeMs(budget: AuthorizationReadBudget): number {
  const remaining = budget.deadline - Date.now();
  if (budget.signal?.aborted || remaining <= 0) throw new AuthorizationReadBudgetExceededError();
  return Math.max(1, Math.floor(Math.min(remaining, budget.maxTimeMS)));
}

/** Gate a query on its budget and bound its server time. Without a budget the query is untouched. */
export function applyReadBudget<Q extends { maxTimeMS(ms: number): Q }>(query: Q, budget: AuthorizationReadBudget | undefined): Q {
  if (!budget) return query;
  return query.maxTimeMS(readBudgetMaxTimeMs(budget));
}

export function mongoErrorCode(err: unknown): number | null {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'number' ? code : null;
}

/**
 * Run a sanctioned operation, mapping every failure that is not already one of
 * this family's sanitized errors to the module's operational error. The driver
 * error, its message and its filter are dropped on purpose.
 */
export async function guarded<T>(moduleName: string, run: () => Promise<T>, budget?: AuthorizationReadBudget): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof AuthorizationModelError) throw err;
    // Only a read that carried a budget can have been cut short by it; without one these stay operational failures.
    if (budget && (mongoErrorCode(err) === MONGO_MAX_TIME_MS_EXPIRED || (err instanceof Error && err.name === 'AbortError'))) {
      throw new AuthorizationReadBudgetExceededError();
    }
    throw new AuthorizationModelOperationalError(moduleName);
  }
}

export interface ExpectedIndex {
  key: Record<string, 1 | -1>;
  unique?: boolean;
  partialFilterExpression?: Record<string, unknown>;
}

interface CatalogIndex {
  name?: string;
  key?: Record<string, unknown>;
  unique?: boolean;
  partialFilterExpression?: unknown;
}

const sameKey = (actual: Record<string, unknown> | undefined, expected: Record<string, unknown>): boolean => {
  if (!actual) return false;
  const a = Object.entries(actual);
  const e = Object.entries(expected);
  return a.length === e.length && a.every(([name, direction], i) => e[i][0] === name && Number(direction) === Number(e[i][1]));
};

export const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );

const sameOptions = (actual: CatalogIndex, expected: ExpectedIndex): boolean =>
  (actual.unique === true) === (expected.unique === true) &&
  canonicalJson(actual.partialFilterExpression ?? null) === canonicalJson(expected.partialFilterExpression ?? null);

/** The slice of a Mongoose Model the bootstrap procedure drives; declared structurally so any owner module's Model fits. */
export interface IndexableModel {
  createCollection(): Promise<unknown>;
  createIndexes(): Promise<unknown>;
  collection: { name: string; listIndexes(options: { readPreference: 'primary' }): { toArray(): Promise<unknown[]> } };
}

/** Whether some catalog index carries the expected key spec AND options; other same-key indexes do not count against it. */
export const hasExpectedIndex = (catalog: readonly CatalogIndex[], spec: ExpectedIndex): boolean =>
  catalog.some((idx) => sameKey(idx.key, spec.key) && sameOptions(idx, spec));

async function readCatalog(model: IndexableModel): Promise<CatalogIndex[]> {
  return (await model.collection.listIndexes({ readPreference: 'primary' }).toArray()) as CatalogIndex[];
}

/**
 * The collection/index procedure every authorization collection follows at boot,
 * in this order: create the collection (a concurrent booter having created it
 * first — code 48 — is a success), build the schema's indexes, then verify on the
 * primary that every expected index exists with the expected key spec and options.
 *
 * The verification is presence-based: an index the schema does not declare is
 * tolerated and never dropped. Anything else — another create error, an index
 * option conflict (codes 85/86), a missing index — is a controlled failure that
 * stops boot before a single initial row is written.
 */
export async function ensureCollectionAndIndexes(moduleName: string, model: IndexableModel, expected: readonly ExpectedIndex[]): Promise<void> {
  const collection = model.collection.name;
  try {
    await model.createCollection();
  } catch (err) {
    if (mongoErrorCode(err) !== 48) {
      throw new AuthorizationIndexError(moduleName, collection, 'create-collection-failed', mongoErrorCode(err), []);
    }
  }

  try {
    await model.createIndexes();
  } catch (err) {
    let conflicting: string[] = [];
    try {
      const catalog = await readCatalog(model);
      conflicting = catalog
        .filter((idx) => expected.some((spec) => sameKey(idx.key, spec.key) && !hasExpectedIndex(catalog, spec)))
        .map((idx) => String(idx.name))
        .filter(Boolean);
    } catch {
      // The conflict report is best effort; the original failure is what matters.
    }
    throw new AuthorizationIndexError(moduleName, collection, 'create-indexes-failed', mongoErrorCode(err), conflicting);
  }

  let catalog: CatalogIndex[];
  try {
    catalog = await readCatalog(model);
  } catch (err) {
    throw new AuthorizationIndexError(moduleName, collection, 'create-indexes-failed', mongoErrorCode(err), []);
  }
  for (const spec of expected) {
    // MongoDB lets indexes with one key spec and different options coexist, so an expected index is present
    // when ANY same-key index carries its options, not only the first one the catalog lists.
    const sameKeyed = catalog.filter((idx) => sameKey(idx.key, spec.key));
    if (hasExpectedIndex(catalog, spec)) continue;
    const label = Object.entries(spec.key)
      .map(([name, direction]) => `${name}_${direction}`)
      .join('_');
    if (sameKeyed.length === 0) throw new AuthorizationIndexError(moduleName, collection, 'index-missing', null, [label]);
    throw new AuthorizationIndexError(
      moduleName,
      collection,
      'index-option-mismatch',
      null,
      sameKeyed.map((idx) => String(idx.name ?? label)),
    );
  }
}

/** Reject a page size before any query is issued: an integer in `[1, max]`, defaulting when omitted. */
export function resolveLimit(moduleName: string, limit: number | undefined, options: { fallback: number; max: number }): number {
  if (limit === undefined) return options.fallback;
  if (!Number.isInteger(limit) || limit < 1 || limit > options.max) {
    throw new AuthorizationModelValidationError(moduleName, 'limit out of range');
  }
  return limit;
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export const sha256Hex = (input: string | Uint8Array): string => createHash('sha256').update(input).digest('hex');

export const isObjectId = (value: unknown): value is Types.ObjectId =>
  typeof value === 'object' && value !== null && (value as { _bsontype?: unknown })._bsontype === 'ObjectId';

/** ObjectId equality where an absent id equals only another absent id. */
export const sameObjectId = (a: Types.ObjectId | null | undefined, b: Types.ObjectId | null | undefined): boolean =>
  a == null || b == null ? a == b : a.equals(b);

/** Equality of two raw field values: ObjectIds by value, anything else strictly. */
export const sameIdOrValue = (a: unknown, b: unknown): boolean =>
  isObjectId(a) || isObjectId(b) ? sameObjectId(a as Types.ObjectId | null | undefined, b as Types.ObjectId | null | undefined) : a === b;

/** Element-wise equality of two ordered ObjectId lists. */
export const sameObjectIdList = (a: readonly Types.ObjectId[], b: readonly Types.ObjectId[]): boolean =>
  a.length === b.length && a.every((id, i) => id.equals(b[i]));

/** Element-wise equality of two ordered lists, e.g. the principal keys a head and its manifest each carry. */
export const sameStringList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * Runtime capability brands. The static types carry a separate, unexported
 * `unique symbol` brand so a caller cannot build a value of these types; these
 * registered symbols let the sanctioned consumers refuse a plain object that
 * was merely cast into the type. They are misuse prevention, not a security
 * boundary — code that can call `Symbol.for` is trusted code.
 */
export const RUNTIME_BRANDS = {
  acceptedActorCas: Symbol.for('crowi.authorization.acceptedActorCas'),
  authoritativeActorSnapshot: Symbol.for('crowi.authorization.authoritativeActorSnapshot'),
  roleDeactivationPermit: Symbol.for('crowi.authorization.roleDeactivationPermit'),
  managerLossAssessment: Symbol.for('crowi.authorization.managerLossAssessment'),
  snapshotManifestClaim: Symbol.for('crowi.authorization.snapshotManifestClaim'),
} as const;

export const hasRuntimeBrand = (value: unknown, brand: symbol): boolean =>
  typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[brand] === true;

export function assertRuntimeBrand(moduleName: string, value: unknown, brand: symbol, what: string): void {
  if (!hasRuntimeBrand(value, brand)) {
    throw new AuthorizationModelValidationError(moduleName, `${what} was not issued by its sanctioned owner`);
  }
}

/** Outcome of a relation-row write: applied or a no-op on a generation, or refused because the capability does not vouch for the pair. */
export type RelationWriteResult = { kind: 'applied' | 'generation-noop' } | { kind: 'rejected'; reason: 'capability-mismatch' };

/** The slice of a native collection the generation-conditioned relation write drives. */
export interface RelationWriteCollection {
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options: { upsert: boolean },
  ): Promise<{ matchedCount: number; upsertedCount: number }>;
}

/**
 * The one write both relation views (Role membership, link claim) use: set `present` and the actor
 * generation on a pair, but only over a row whose `actorGeneration` is strictly older, so a delayed
 * write can never resurrect a state a newer accepted CAS already replaced.
 *
 * With that `$lt` in the filter, MongoDB does not retry a duplicate-key upsert, so an E11000 here does
 * NOT mean "a newer row exists" — two writers can both miss an absent row and race to insert it, and
 * the loser may be the newer one. The conditional update is therefore reissued once without upsert:
 * matched means the older row was updated, unmatched means the existing row is at least as new.
 */
export async function writeRelationRow(
  collection: RelationWriteCollection,
  identity: { first: [string, unknown]; userId: unknown },
  input: { present: boolean; generation: number; createdAt?: Date },
): Promise<'applied' | 'generation-noop'> {
  const [firstField, firstValue] = identity.first;
  const filter = { [firstField]: firstValue, userId: identity.userId, actorGeneration: { $lt: input.generation } };
  const update = {
    $set: { present: input.present, actorGeneration: input.generation },
    $setOnInsert: { [firstField]: firstValue, userId: identity.userId, createdAt: input.createdAt ?? new Date() },
  };
  try {
    const result = await collection.updateOne(filter, update, { upsert: true });
    return result.matchedCount + result.upsertedCount > 0 ? 'applied' : 'generation-noop';
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    const retried = await collection.updateOne(filter, update, { upsert: false });
    return retried.matchedCount === 1 ? 'applied' : 'generation-noop';
  }
}

/**
 * Bring one actor's rows of a relation view to an authoritative snapshot: every `wanted` target becomes
 * present and every present row outside that set becomes a tombstone, each through `writeRelationRow`, so
 * a row already at or above the snapshot's generation is never rewritten. `listPresent` runs after the
 * upserts, so it sees the rows they just wrote.
 */
export async function reconcileRelationRows(
  collection: RelationWriteCollection,
  input: {
    firstField: string;
    userId: Types.ObjectId;
    generation: number;
    wanted: readonly Types.ObjectId[];
    listPresent: () => Promise<readonly Types.ObjectId[]>;
  },
): Promise<{ upserted: number; tombstoned: number }> {
  const { firstField, userId, generation } = input;
  const wanted = new Set(input.wanted.map((id) => id.toHexString()));
  let upserted = 0;
  let tombstoned = 0;

  for (const id of input.wanted) {
    const outcome = await writeRelationRow(collection, { first: [firstField, id], userId }, { present: true, generation });
    if (outcome === 'applied') upserted++;
  }
  for (const id of await input.listPresent()) {
    if (wanted.has(id.toHexString())) continue;
    const outcome = await writeRelationRow(collection, { first: [firstField, id], userId }, { present: false, generation });
    if (outcome === 'applied') tombstoned++;
  }
  return { upserted, tombstoned };
}
