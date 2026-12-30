import type { mongo, Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { RawFieldEvidence } from './access-components';
import { PAGE_WRITE_SITE_PROFILES, type PageWriteSiteKey, type PageWriteSiteProfile, type PluginMetadataSiteKey } from './page-write-site-keys';
import type { PageDocument, PageModel } from './page';
import { type PluginMetadataNamespace, pluginMetadataField } from './plugin-metadata-namespace';

/**
 * The narrow, per-site write path into the Page collection. A file that writes Pages outside
 * `models/page.ts` takes the writer of its own site key once, at module load, and passes the
 * current `crowi` on every write; it never holds the raw Model. What the writer will issue is
 * fixed by the site's profile (`PAGE_WRITE_SITE_PROFILES`): the operators it may use and the
 * fields each may name. Anything else is refused before a query is built.
 *
 * Runtime imports here are limited to the keys module. `PageDocument`, `PageModel` and `Crowi`
 * are erased type imports, so `models/page.ts` (which registers the raw Model through this
 * module) and the page-history services (which acquire writers from it) never form a cycle.
 */

/** The un-wrapped Page model the site writers issue their writes against. */
export type RawPageModel = PageModel;

export type PageWriteBoundaryErrorCode = 'page-model-not-ready' | 'profile-violation' | 'closed-mode-write' | 'unregistered-site';

/** Thrown by the writer and by the boundary view. Carries a fixed code and message, never an id, a filter or an update. */
export class PageWriteBoundaryError extends Error {
  readonly code: PageWriteBoundaryErrorCode;

  constructor(code: PageWriteBoundaryErrorCode) {
    super(`page write boundary: ${code}`);
    this.name = 'PageWriteBoundaryError';
    this.code = code;
  }
}

type SiteProfile<K extends PageWriteSiteKey> = (typeof PAGE_WRITE_SITE_PROFILES)[K];

/** An update that uses only the operators, and per operator only the fields, that the site's profile declares. */
export type PageSiteUpdate<K extends PageWriteSiteKey> = {
  readonly [Op in Exclude<keyof SiteProfile<K>, 'deleteOne'>]?: {
    readonly [F in SiteProfile<K>[Op] extends readonly (infer Field)[] ? Field & string : never]?: unknown;
  };
};

export type PageSiteFilter = Readonly<Record<string, unknown>>;

/** One conditional `updateOne` of a batch. */
export type PageSiteBulkOperation<K extends PageWriteSiteKey> = { readonly filter: PageSiteFilter; readonly update: PageSiteUpdate<K> };

export interface PageSiteFindOneAndUpdateOptions {
  returnDocument: 'after' | 'before';
}

/**
 * What a site's module holds. Every method takes the `crowi` whose Page model it writes, so the
 * writer can be created before any Crowi exists. It exposes no generic Model or Query, no
 * `save()` path and no free-form update.
 */
export interface SanctionedPageWriter<K extends PageWriteSiteKey = PageWriteSiteKey> {
  readonly key: K;
  updateOne(crowi: Crowi, filter: PageSiteFilter, update: PageSiteUpdate<K>): Promise<mongo.UpdateResult>;
  findOneAndUpdate(crowi: Crowi, filter: PageSiteFilter, update: PageSiteUpdate<K>, options: PageSiteFindOneAndUpdateOptions): Promise<PageDocument | null>;
  /** The same conditional `updateOne`s in one unordered `bulkWrite`. Every element is checked before any is sent. */
  bulkUpdateOne(crowi: Crowi, operations: readonly PageSiteBulkOperation<K>[]): Promise<mongo.BulkWriteResult>;
  /**
   * Delete one exact row. Only a key whose profile declares `deleteOne` may use it, and only with a filter that names
   * the row by a single ObjectId `_id`, pins `historyTransition: null` and pins exactly one form of the access
   * transition: `accessPolicyTransition: null`, or the joint marker's operation id, fence and kind with its generation.
   */
  readonly deleteOne: SiteProfile<K> extends { readonly deleteOne: 'exact-identity' }
    ? (crowi: Crowi, filter: PageSiteFilter) => Promise<{ deletedCount: number }>
    : never;
}

// One raw Model per Crowi. The Model itself is process-global (one default connection), the slot
// only records that this Crowi's `setupModels` has compiled it.
const rawPageModels = new WeakMap<Crowi, RawPageModel>();

/** Internal surface of `models/page.ts`: called once, right after it compiles the raw Page model. */
export function registerRawPageModel(crowi: Crowi, model: RawPageModel): void {
  rawPageModels.set(crowi, model);
}

function resolveRawPageModel(crowi: Crowi): RawPageModel {
  const model = rawPageModels.get(crowi);
  if (!model) throw new PageWriteBoundaryError('page-model-not-ready');
  return model;
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

/** Reject an update whose operators or fields are outside the profile. Checks names only, never values. */
function assertUpdateWithinProfile(profile: PageWriteSiteProfile, update: unknown): void {
  if (!isPlainRecord(update)) throw new PageWriteBoundaryError('profile-violation');
  const operators = Object.keys(update);
  if (operators.length === 0) throw new PageWriteBoundaryError('profile-violation');
  for (const operator of operators) {
    const allowedFields = (profile as Record<string, readonly string[] | undefined>)[operator];
    if (operator !== '$set' && operator !== '$unset' && operator !== '$inc') throw new PageWriteBoundaryError('profile-violation');
    if (!allowedFields) throw new PageWriteBoundaryError('profile-violation');
    const fields = update[operator];
    if (!isPlainRecord(fields)) throw new PageWriteBoundaryError('profile-violation');
    for (const field of Object.keys(fields)) {
      if (!allowedFields.includes(field)) throw new PageWriteBoundaryError('profile-violation');
    }
  }
}

const JOINT_MARKER_KEYS = ['accessPolicyTransition.operationId', 'accessPolicyTransition.fence', 'accessPolicyTransition.kind', 'accessGeneration'] as const;

/** Reject a delete filter that does not identify one row with both transitions pinned. Checks the shape only, never ids. */
function assertExactIdentityDeleteFilter(filter: unknown): void {
  if (!isPlainRecord(filter)) throw new PageWriteBoundaryError('profile-violation');
  const id = filter._id;
  if (!(typeof id === 'object' && id !== null && (id as { _bsontype?: unknown })._bsontype === 'ObjectId'))
    throw new PageWriteBoundaryError('profile-violation');
  if (!Object.hasOwn(filter, 'historyTransition') || filter.historyTransition !== null) throw new PageWriteBoundaryError('profile-violation');
  const markerNull = Object.hasOwn(filter, 'accessPolicyTransition');
  const jointKeys = JOINT_MARKER_KEYS.filter((key) => Object.hasOwn(filter, key));
  if (markerNull) {
    if (filter.accessPolicyTransition !== null || jointKeys.length > 0) throw new PageWriteBoundaryError('profile-violation');
    return;
  }
  if (jointKeys.length !== JOINT_MARKER_KEYS.length) throw new PageWriteBoundaryError('profile-violation');
  for (const key of JOINT_MARKER_KEYS) {
    const value = filter[key];
    if (value === null || value === undefined || isPlainRecord(value)) throw new PageWriteBoundaryError('profile-violation');
  }
}

/**
 * The writer for one site. Nothing is bound to a Model here: each call looks up the raw Model of
 * the `crowi` it is given, and throws `page-model-not-ready` when `setupModels` has not run.
 */
export function acquirePageWriteSite<K extends PageWriteSiteKey>(key: K): SanctionedPageWriter<K> {
  const profile: PageWriteSiteProfile | undefined = PAGE_WRITE_SITE_PROFILES[key];
  if (!profile) throw new PageWriteBoundaryError('unregistered-site');

  const writer = {
    key,
    async updateOne(crowi: Crowi, filter: PageSiteFilter, update: PageSiteUpdate<K>) {
      const Page = resolveRawPageModel(crowi);
      assertUpdateWithinProfile(profile, update);
      return Page.updateOne(filter as Record<string, unknown>, update as Record<string, unknown>).exec();
    },
    async findOneAndUpdate(crowi: Crowi, filter: PageSiteFilter, update: PageSiteUpdate<K>, options: PageSiteFindOneAndUpdateOptions) {
      const Page = resolveRawPageModel(crowi);
      assertUpdateWithinProfile(profile, update);
      return Page.findOneAndUpdate(filter as Record<string, unknown>, update as Record<string, unknown>, { returnDocument: options.returnDocument }).exec();
    },
    async bulkUpdateOne(crowi: Crowi, operations: readonly PageSiteBulkOperation<K>[]) {
      const Page = resolveRawPageModel(crowi);
      for (const { update } of operations) assertUpdateWithinProfile(profile, update);
      return Page.bulkWrite(
        operations.map(({ filter, update }) => ({ updateOne: { filter: filter as Record<string, unknown>, update: update as Record<string, unknown> } })),
        { ordered: false },
      );
    },
    async deleteOne(crowi: Crowi, filter: PageSiteFilter) {
      if (profile.deleteOne !== 'exact-identity') throw new PageWriteBoundaryError('profile-violation');
      assertExactIdentityDeleteFilter(filter);
      const Page = resolveRawPageModel(crowi);
      return await Page.deleteOne(filter as Record<string, unknown>);
    },
  };
  // A key whose profile has no `deleteOne` gets a method whose type is `never`; at run time it refuses before any query.
  return Object.freeze(writer) as unknown as SanctionedPageWriter<K>;
}

/**
 * The plugin metadata writer: one `$set` or `$unset` of the single field a plugin's namespace names, by Page id and
 * nothing else. The field is derived here from the opaque namespace; a caller can pass neither a path nor an
 * operator, and a namespace that was not minted for a loaded plugin is refused before a query is built. Metadata
 * never touches authorization or content fields.
 */
export interface PluginMetadataWriter {
  readonly key: PluginMetadataSiteKey;
  set(crowi: Crowi, pageId: Types.ObjectId, namespace: PluginMetadataNamespace, value: unknown): Promise<mongo.UpdateResult>;
  remove(crowi: Crowi, pageId: Types.ObjectId, namespace: PluginMetadataNamespace): Promise<mongo.UpdateResult>;
}

export function acquirePluginMetadataWriter(key: PluginMetadataSiteKey): PluginMetadataWriter {
  const fieldOf = (namespace: PluginMetadataNamespace): string => {
    const field = pluginMetadataField(namespace);
    if (!field) throw new PageWriteBoundaryError('profile-violation');
    return field;
  };
  return Object.freeze({
    key,
    async set(crowi: Crowi, pageId: Types.ObjectId, namespace: PluginMetadataNamespace, value: unknown) {
      const field = fieldOf(namespace);
      return resolveRawPageModel(crowi)
        .updateOne({ _id: pageId }, { $set: { [field]: value } })
        .exec();
    },
    async remove(crowi: Crowi, pageId: Types.ObjectId, namespace: PluginMetadataNamespace) {
      const field = fieldOf(namespace);
      return resolveRawPageModel(crowi)
        .updateOne({ _id: pageId }, { $unset: { [field]: '' } })
        .exec();
    },
  });
}

// ---------------------------------------------------------------------------------------------
// The joint path operation's write context
// ---------------------------------------------------------------------------------------------

/**
 * What a joint path operation pins on every Page write it issues outside the marker helpers (the move with its epoch,
 * the lifecycle-owner lineage reset, an exact delete): the marker it owns at N + 1, and the Page's source and content
 * base as its child sealed them once. Only `service/page-access/joint-hierarchy.ts` mints one, after it verified the
 * parent, the child's seal and the marker against each other; a writer refuses anything it did not mint.
 */
export interface JointPageWriteContext {
  readonly pageId: Types.ObjectId;
  readonly marker: Readonly<{ operationId: Types.ObjectId; fence: string; kind: string; generation: number }>;
  readonly source: Readonly<{
    path: string;
    redirectTo: string | null;
    status: RawFieldEvidence<string | null>;
    effectiveAccessPolicyId: RawFieldEvidence<Types.ObjectId | null>;
    creator: RawFieldEvidence<Types.ObjectId | null>;
    grant: RawFieldEvidence<number | null>;
    grantedUsers: RawFieldEvidence<readonly Types.ObjectId[]>;
    revision: RawFieldEvidence<Types.ObjectId | null>;
    currentRevision: RawFieldEvidence<Types.ObjectId | null>;
    collabLifecycleVersion: RawFieldEvidence<number | null>;
  }>;
}

const mintedJointContexts = new WeakSet<object>();

/** Internal surface of `joint-hierarchy.ts`: freeze and remember a context it verified. */
export function mintJointPageWriteContext<T extends JointPageWriteContext>(context: T): T {
  const frozen = Object.freeze(context);
  mintedJointContexts.add(frozen);
  return frozen;
}

/** Refuse a joint write whose context was not minted by the verifier. */
export function assertJointPageWriteContext(context: unknown): asserts context is JointPageWriteContext {
  if (typeof context !== 'object' || context === null || !mintedJointContexts.has(context)) throw new PageWriteBoundaryError('profile-violation');
}

/** A raw field as a predicate: an absent field as absent, a present one (null included) as its value. */
const rawFieldClause = (field: string, evidence: RawFieldEvidence<unknown>): Record<string, unknown> =>
  evidence.present ? { [field]: Array.isArray(evidence.value) ? [...evidence.value] : evidence.value } : { [field]: { $exists: false } };

/**
 * The filter every joint write starts from: the exact marker at its generation, the sealed identity fields
 * (creator / grant / listed users) and the content base (revision, current revision and the collab epoch, each with
 * its raw presence). The caller adds the fields it moves, as source or final.
 */
export function jointPageBaseFilter(context: JointPageWriteContext): Record<string, unknown> {
  const { marker, source } = context;
  return {
    _id: context.pageId,
    'accessPolicyTransition.operationId': marker.operationId,
    'accessPolicyTransition.fence': marker.fence,
    'accessPolicyTransition.kind': marker.kind,
    accessGeneration: marker.generation,
    historyTransition: null,
    $and: [
      rawFieldClause('creator', source.creator),
      rawFieldClause('grant', source.grant),
      rawFieldClause('grantedUsers', source.grantedUsers),
      rawFieldClause('revision', source.revision),
      rawFieldClause('currentRevision', source.currentRevision),
      rawFieldClause('collabLifecycleVersion', source.collabLifecycleVersion),
    ],
  };
}
