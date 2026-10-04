import type { SearchDriver, SearchHits, SearchQuery } from '@crowi/plugin-api';
import { type QueryFilter, Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { isObjectId } from 'src/models/authorization-model-support';
import type { PageDocument } from 'src/models/page';
import { objectIdHex as hex } from 'src/models/page-access-canonical';
import { readCurrentPolicy } from 'src/models/page-access-policy';
import type { PagePermissionLevel } from 'src/models/page-permission-level';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { createLogger } from 'src/util/logger';
import type { Decision } from '../page-authorization';
import { readRequestAuthority } from '../page-authorization-evaluator';
import { legacyTargetOf, type MigrationPageRow, readEveryoneHex, verifiedHeadDigest } from './cutover-reconcile';
import { getCutoverSnapshot } from './cutover-state';

/**
 * A: the report-only comparison the compare mode runs next to every legacy decision. The legacy answer is what the
 * request gets; the model answer for the same request, Page and level is resolved on its own, measured against it and
 * only reported. A shadow that fails is reported as unavailable and never changes the request.
 *
 * A reported difference carries the surface, the level, a fixed category, the Page and actor ids, the two decisions and
 * counts — never a query, a path, a body, a name, a binding list, link data or a driver message. One attempt reports at
 * most twenty ids and never the same target and level twice.
 */

export type CutoverDiagnosticCategory =
  | 'denial-shape'
  | 'restricted-manage-downgrade'
  | 'redirect-target-denied'
  | 'legacy-history-pending'
  | 'backfill-required'
  | 'search-recheck-required'
  | 'unexpected'
  | 'shadow-unavailable';

/** Expected differences, differences a stopped maintenance resolves, and differences someone has to investigate. */
export const CATEGORY_CLASS: Readonly<Record<CutoverDiagnosticCategory, 'expected' | 'maintenance' | 'investigate'>> = Object.freeze({
  'denial-shape': 'expected',
  'restricted-manage-downgrade': 'expected',
  'redirect-target-denied': 'expected',
  'legacy-history-pending': 'maintenance',
  'backfill-required': 'maintenance',
  'search-recheck-required': 'maintenance',
  unexpected: 'investigate',
  'shadow-unavailable': 'investigate',
});

export type CutoverSurface = 'point' | 'batch' | 'recipient' | 'collab' | 'scope' | 'link-claim' | 'revision' | 'query' | 'search';

export type CutoverDiagnostic = Readonly<{
  surface: CutoverSurface;
  level: PagePermissionLevel;
  category: CutoverDiagnosticCategory;
  pageId: string | null;
  actorId: string;
  legacy: string | null;
  model: string | null;
  count?: number;
}>;

const MAX_IDS_PER_ATTEMPT = 20;

/** The sink the diagnostics go to. A test replaces it; production writes one structured record per diagnostic. */
export const COMPARE_REPORTER = {
  report: (diagnostic: CutoverDiagnostic): void => {
    const log = createLogger('crowi:authorization:cutover-compare');
    const data = { ...diagnostic };
    if (CATEGORY_CLASS[diagnostic.category] === 'expected') log.debug('authorization compare difference', data);
    else log.warn('authorization compare difference', data);
  },
};

/** Whether this process compares: the boot-time cutover is compare, and no test override set a model authority. */
export function isComparing(crowi: Crowi): boolean {
  try {
    return readRequestAuthority(crowi).mode === 'legacy' && getCutoverSnapshot(crowi).mode === 'compare';
  } catch {
    return false;
  }
}

/** One attempt's budget: at most twenty ids, each target and level once. */
export class CompareAttempt {
  private readonly seen = new Set<string>();
  private ids = 0;

  report(diagnostic: CutoverDiagnostic): void {
    const key = `${diagnostic.surface}:${diagnostic.level}:${diagnostic.pageId ?? '-'}:${diagnostic.actorId}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (diagnostic.pageId !== null) {
      if (this.ids >= MAX_IDS_PER_ATTEMPT) return;
      this.ids += 1;
    }
    try {
      COMPARE_REPORTER.report(Object.freeze({ ...diagnostic }));
    } catch {
      // A reporting failure never reaches the request.
    }
  }
}

const isDenial = (decision: string | null): boolean => decision === 'deny-forbidden' || decision === 'deny-hidden';

/** Whether the Page or the actor is still short of its migrated state: no pointer, a head that is not the legacy target, or claims that differ. */
async function needsBackfill(crowi: Crowi, page: MigrationPageRow, actorId: Types.ObjectId): Promise<boolean> {
  const pointer = page.effectiveAccessPolicyId;
  if (!isObjectId(pointer)) return true;
  const everyoneHex = await readEveryoneHex(crowi);
  if (everyoneHex === null) return true;
  const target = legacyTargetOf(page, everyoneHex);
  if (target.kind !== 'ok') return true;
  const head = await readCurrentPolicy(crowi, pointer);
  if (!head || (await verifiedHeadDigest(crowi, head)) !== target.digest) return true;
  if (target.claimants.includes(hex(actorId))) {
    const state = await readUserAuthorizationState(crowi, actorId);
    if (!state.claims.some((claim) => claim.pageId.equals(page._id))) return true;
  }
  return false;
}

/**
 * A-5: why two decisions on the same Page, actor and level differ. Both refusing is the same refusal. A difference is
 * given a specific cause only when the Page shows it: a history marker alone holding the legacy answer at pending, a
 * Page or actor not yet in its migrated state, the RESTRICTED creator-only MANAGE, a stub whose target the model also
 * requires. Anything else is unexpected.
 */
export async function classifyPageDifference(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; actorId: Types.ObjectId; level: PagePermissionLevel; legacy: string | null; model: string | null },
): Promise<CutoverDiagnosticCategory | null> {
  if (input.legacy === input.model) return null;
  if (isDenial(input.legacy) && isDenial(input.model)) return 'denial-shape';
  const page = (await crowi.model('Page').collection.findOne({ _id: input.pageId }, { readPreference: 'primary' })) as MigrationPageRow | null;
  if (!page) return 'unexpected';
  if (input.legacy === 'pending' && input.model === 'allow' && page.historyTransition && !page.accessPolicyTransition) return 'legacy-history-pending';
  if (await needsBackfill(crowi, page, input.actorId)) return 'backfill-required';
  const isCreator = isObjectId(page.creator) && page.creator.equals(input.actorId);
  if (page.grant === 2 && !isCreator && input.level === 'manage' && input.legacy === 'allow' && isDenial(input.model)) return 'restricted-manage-downgrade';
  if (page.redirectTo !== undefined && page.redirectTo !== null && input.legacy === 'allow' && isDenial(input.model)) return 'redirect-target-denied';
  return 'unexpected';
}

/**
 * Compare one decision pair and report it. `model` resolves the shadow lazily; a shadow that throws is
 * `shadow-unavailable`. Never throws.
 */
export async function comparePageDecisions(
  crowi: Crowi,
  input: {
    surface: CutoverSurface;
    level: PagePermissionLevel;
    pageId: Types.ObjectId;
    actorId: Types.ObjectId;
    legacy: Decision | 'claim-eligible' | 'ineligible';
    model: () => Promise<Decision | 'claim-eligible' | 'ineligible'>;
    attempt?: CompareAttempt;
  },
): Promise<void> {
  const attempt = input.attempt ?? new CompareAttempt();
  const base = { surface: input.surface, level: input.level, pageId: hex(input.pageId), actorId: hex(input.actorId), legacy: input.legacy };
  let model: string;
  try {
    model = await input.model();
  } catch {
    attempt.report({ ...base, category: 'shadow-unavailable', model: null });
    return;
  }
  try {
    const category = await classifyPageDifference(crowi, { pageId: input.pageId, actorId: input.actorId, level: input.level, legacy: input.legacy, model });
    if (category) attempt.report({ ...base, category, model });
  } catch {
    attempt.report({ ...base, category: 'shadow-unavailable', model });
  }
}

/** Run a comparison without letting anything it does reach the caller. */
export async function shadow(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch {
    // The comparison is a report; the request never waits on its failure.
  }
}

type IdRow = { _id: Types.ObjectId };

/**
 * A-4: the set difference between the legacy and model filters of one list or count request: both totals, then at most
 * twenty ids from each side, each classified like a point decision. Runs only while comparing; never throws.
 */
export async function compareQueryAuthorization(
  crowi: Crowi,
  input: {
    actorId: Types.ObjectId;
    level: PagePermissionLevel;
    lifecycle: 'live' | 'any';
    legacy: { readFilter: QueryFilter<PageDocument> };
    model: () => Promise<{ readFilter: QueryFilter<PageDocument> }>;
  },
): Promise<void> {
  const attempt = new CompareAttempt();
  const actorHex = hex(input.actorId);
  let model: { readFilter: QueryFilter<PageDocument> };
  try {
    model = await input.model();
  } catch {
    attempt.report({ surface: 'query', level: input.level, category: 'shadow-unavailable', pageId: null, actorId: actorHex, legacy: null, model: null });
    return;
  }
  await shadow(async () => {
    const Page = crowi.model('Page');
    const legacyOnlyFilter = { $and: [input.legacy.readFilter, { $nor: [model.readFilter] }] } as QueryFilter<PageDocument>;
    const modelOnlyFilter = { $and: [model.readFilter, { $nor: [input.legacy.readFilter] }] } as QueryFilter<PageDocument>;
    const [legacyCount, modelCount, legacyOnlyCount, modelOnlyCount] = await Promise.all([
      Page.countDocuments(input.legacy.readFilter).exec(),
      Page.countDocuments(model.readFilter).exec(),
      Page.countDocuments(legacyOnlyFilter).exec(),
      Page.countDocuments(modelOnlyFilter).exec(),
    ]);
    if (legacyOnlyCount === 0 && modelOnlyCount === 0) return;
    const [legacyOnly, modelOnly] = await Promise.all([
      Page.find(legacyOnlyFilter).select('_id').sort({ _id: 1 }).limit(MAX_IDS_PER_ATTEMPT).lean<IdRow[]>().exec(),
      Page.find(modelOnlyFilter).select('_id').sort({ _id: 1 }).limit(MAX_IDS_PER_ATTEMPT).lean<IdRow[]>().exec(),
    ]);
    const categories = new Set<CutoverDiagnosticCategory>();
    for (const row of legacyOnly) {
      const category = await classifyPageDifference(crowi, {
        pageId: row._id,
        actorId: input.actorId,
        level: input.level,
        legacy: 'allow',
        model: 'deny-forbidden',
      });
      if (!category) continue;
      categories.add(category);
      attempt.report({ surface: 'query', level: input.level, category, pageId: hex(row._id), actorId: actorHex, legacy: 'allow', model: 'deny-forbidden' });
    }
    for (const row of modelOnly) {
      const category = await classifyPageDifference(crowi, {
        pageId: row._id,
        actorId: input.actorId,
        level: input.level,
        legacy: 'deny-forbidden',
        model: 'allow',
      });
      if (!category) continue;
      categories.add(category);
      attempt.report({ surface: 'query', level: input.level, category, pageId: hex(row._id), actorId: actorHex, legacy: 'deny-forbidden', model: 'allow' });
    }
    // The totals, and how many differing Pages were left out of the samples above.
    attempt.report({
      surface: 'query',
      level: input.level,
      category: categories.size === 1 ? [...categories][0] : 'unexpected',
      pageId: null,
      actorId: actorHex,
      legacy: String(legacyCount),
      model: String(modelCount),
      count: legacyOnlyCount + modelOnlyCount,
    });
  });
}

/**
 * A-4 for search: the same keyword, type, prefix, offset and limit queried once more under the model sets of the same
 * request, and the page id sets and totals compared. An id one side has and the other lacks is classified by the Mongo
 * state of the Page under both filters; when Mongo cannot explain it (both filters agree) the index has to be rebuilt
 * and the request observed again, which is `search-recheck-required`. Never throws, never touches the response.
 */
export async function compareSearchAuthorization(
  crowi: Crowi,
  input: {
    driver: SearchDriver;
    query: SearchQuery;
    legacyResult: SearchHits;
    actorId: Types.ObjectId;
    legacyFilter: QueryFilter<PageDocument>;
    shadowViewer: { readFilter: QueryFilter<PageDocument> };
    shadowAuthorization: Omit<NonNullable<SearchQuery['authorization']>, 'authority' | 'level'>;
  },
): Promise<void> {
  const attempt = new CompareAttempt();
  const actorHex = hex(input.actorId);
  let shadowResult: SearchHits;
  try {
    shadowResult = await input.driver.query({ ...input.query, authorization: { level: 'read', authority: 'model', ...input.shadowAuthorization } });
  } catch {
    attempt.report({ surface: 'search', level: 'read', category: 'shadow-unavailable', pageId: null, actorId: actorHex, legacy: null, model: null });
    return;
  }
  await shadow(async () => {
    const legacyIds = new Set(input.legacyResult.hits.map((hit) => hit.id));
    const modelIds = new Set(shadowResult.hits.map((hit) => hit.id));
    const onlyOne = [...[...legacyIds].filter((id) => !modelIds.has(id)), ...[...modelIds].filter((id) => !legacyIds.has(id))];
    if (onlyOne.length === 0 && input.legacyResult.total === shadowResult.total) return;
    const Page = crowi.model('Page');
    for (const id of onlyOne.slice(0, MAX_IDS_PER_ATTEMPT)) {
      if (!/^[0-9a-f]{24}$/.test(id)) continue;
      const [inLegacy, inModel] = await Promise.all([
        Page.countDocuments({ $and: [{ _id: id }, input.legacyFilter] } as QueryFilter<PageDocument>).exec(),
        Page.countDocuments({ $and: [{ _id: id }, input.shadowViewer.readFilter] } as QueryFilter<PageDocument>).exec(),
      ]);
      const pageId = new Types.ObjectId(id);
      if (inLegacy === inModel) {
        attempt.report({ surface: 'search', level: 'read', category: 'search-recheck-required', pageId: id, actorId: actorHex, legacy: null, model: null });
        continue;
      }
      const legacy = inLegacy > 0 ? 'allow' : 'deny-forbidden';
      const model = inModel > 0 ? 'allow' : 'deny-forbidden';
      const category = await classifyPageDifference(crowi, { pageId, actorId: input.actorId, level: 'read', legacy, model });
      if (category) attempt.report({ surface: 'search', level: 'read', category, pageId: id, actorId: actorHex, legacy, model });
    }
    if (onlyOne.length === 0 && input.legacyResult.total !== shadowResult.total) {
      attempt.report({
        surface: 'search',
        level: 'read',
        category: 'search-recheck-required',
        pageId: null,
        actorId: actorHex,
        legacy: null,
        model: null,
        count: Math.abs(input.legacyResult.total - shadowResult.total),
      });
    }
  });
}
