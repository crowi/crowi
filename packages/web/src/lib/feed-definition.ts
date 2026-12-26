import {
  type CreateFeedRequest,
  FEED_SCHEMA_VERSION,
  type FeedAudience,
  type FeedAudienceRequest,
  type FeedCondition,
  type FeedDefinition,
  FeedDefinitionSchema,
  FeedDescriptionSchema,
  type FeedKeywordUnavailableCode,
  FeedNameSchema,
  type FeedPathOp,
  type FeedResponseDefinition,
  type FeedRoleRef,
  type FeedSchemaConditionDoc,
  type FeedSchemaResponse,
  FeedTextConditionSchema,
  type FeedUserRef,
  type FeedVisibility,
  isWellFormedFeedPath,
  type SearchPageType,
  SearchPageTypeSchema,
  type UpdateFeedRequest,
} from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';

export type FeedScope = 'all' | 'mine' | 'shared';

export type FeedFormUser = {
  id: string;
  username: string;
  name: string;
  deleted?: true;
};

export type FeedFormUserSlot = {
  id: string;
  user: FeedFormUser | null;
};

export type FeedFormRole = FeedRoleRef;

/** Who a restricted feed is shared with, as the form holds it. */
export type FeedAudienceForm = { users: FeedFormUserSlot[]; roles: FeedFormRole[] };

/** What role refs are resolved against; `undefined` while the schema is not available. */
export type FeedRoleCatalogInput = Pick<FeedSchemaResponse, 'conditions' | 'roles'> | undefined;

export type FeedFormCondition =
  | { id: string; kind: 'path'; op: FeedPathOp; values: string[] }
  | { id: string; kind: 'depth'; min: string; max: string }
  | { id: string; kind: 'author'; users: FeedFormUserSlot[]; viewer: boolean; roles: FeedFormRole[] }
  | { id: string; kind: 'lastUpdater'; users: FeedFormUserSlot[]; viewer: boolean }
  | {
      id: string;
      kind: 'createdAt' | 'updatedAt';
      start: 'none' | 'within' | 'after';
      within: { n: string; unit: 'h' | 'd' | 'w' };
      after: string;
      before: string;
    }
  | { id: string; kind: 'type'; in: SearchPageType[] }
  | { id: string; kind: 'text'; query: string }
  | { id: string; kind: 'locked'; raw: unknown; reason: 'unsupported' | 'unknown' };

export type FeedFormDefinition = {
  schemaVersion: 1;
  sort: { by: 'updatedAt'; dir: 'desc' };
  match: FeedFormCondition[];
  exclude: FeedFormCondition[];
  lockedDefinition: boolean;
  rawDefinition?: unknown;
};

export type FeedDefinitionConversion = {
  definition: FeedFormDefinition;
  lockedCount: number;
  hasDeletedUser: boolean;
  hasHiddenRole: boolean;
};

export type FeedValidationIssue = {
  topKey: string;
  path: string[]; // [] = formErrors-derived form-level issue (topKey is '')
  message: string;
};

export type ValidationErrorDetails = {
  fieldErrors: Record<string, string[]>;
  formErrors: string[];
};

export type FeedDefinitionViewRow =
  | { kind: 'path'; op: FeedPathOp; values: string[] }
  | { kind: 'depth'; min?: number; max?: number }
  | { kind: 'author' | 'lastUpdater'; users: FeedUserRef[]; roles?: FeedRoleRef[]; viewer?: true }
  | { kind: 'createdAt' | 'updatedAt'; after?: string | { within: string }; before?: string }
  | { kind: 'type'; in: SearchPageType[] }
  | { kind: 'text'; query: string }
  | { kind: 'locked' };

export type FeedDefinitionView = {
  match: FeedDefinitionViewRow[];
  exclude: FeedDefinitionViewRow[];
  lockedDefinition: boolean;
};

export type FeedLocalizedValidation = {
  formErrors: string[];
  fieldErrors: { name?: string; description?: string; visibility?: string; audience?: string; definition?: string };
  rowErrors: Record<string, string>;
};

type FeedLimits = FeedSchemaResponse['limits'];
type FieldsInput = { name: string; description: string; visibility: FeedVisibility; audience: FeedAudienceForm };

const SORT = { by: 'updatedAt', dir: 'desc' } as const;
const DEFINITION_KEYS = new Set(['schemaVersion', 'match', 'exclude', 'sort']);
const KNOWN_FIELDS = new Set(['path', 'depth', 'author', 'lastUpdater', 'createdAt', 'updatedAt', 'type', 'text']);
const WITHIN_PATTERN = /^([0-9]+)([hdw])$/;
const LOCAL_DATE_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.0{1,3})?)?$/;

let conditionSequence = 0;

export function newConditionId(): string {
  conditionSequence += 1;
  return `condition-${conditionSequence}`;
}

/** A picked user who can no longer be written back into a definition. */
export const isGoneUser = (user: FeedFormUser): boolean => user.deleted === true || user.username === '';

export const hasGoneUser = (row: FeedFormCondition): boolean =>
  (row.kind === 'author' || row.kind === 'lastUpdater') && row.users.some((slot) => slot.user !== null && isGoneUser(slot.user));

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** JSON with every object's keys sorted, so equal values serialize equally. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function serializeFeedDefinition(definition: FeedDefinition): string {
  return stableStringify(definition);
}

const KEYWORD_UNAVAILABLE: Record<FeedKeywordUnavailableCode, () => string> = {
  unsupported: m['feeds.view.keyword_unavailable_unsupported'],
  'rebuild-required': m['feeds.view.keyword_unavailable_rebuild_required'],
  'not-configured': m['feeds.view.keyword_unavailable_not_configured'],
  unreachable: m['feeds.view.keyword_unavailable_unreachable'],
};

/** This wiki's sentence for why keywords cannot be used; `undefined` for no code or one this build does not know. */
export const keywordUnavailableReason = (code: string | undefined): string | undefined =>
  code !== undefined && Object.hasOwn(KEYWORD_UNAVAILABLE, code) ? KEYWORD_UNAVAILABLE[code as FeedKeywordUnavailableCode]() : undefined;

/** What a reader is told when a request failed on the keyword condition. */
export const keywordFailureMessage = (code: string | undefined): string | undefined =>
  code === 'unreachable' ? m['feeds.view.keyword_error']() : keywordUnavailableReason(code);

export type FeedKeywordState = {
  /** Why a keyword cannot be evaluated; `undefined` when it can. */
  unavailableReason?: string;
  /** How long a saved page may take to show up; 0 when at once or unknown. */
  lagMs: number;
};

export function keywordStateOf(conditions: readonly FeedSchemaConditionDoc[]): FeedKeywordState {
  const doc = conditions.find((condition) => condition.field === 'text');
  if (doc?.available) return { lagMs: doc.indexLagMs ?? 0 };
  return { unavailableReason: keywordUnavailableReason(doc?.unavailableCode) ?? m['feeds.view.degraded_keyword'](), lagMs: 0 };
}

export const hasKeywordCondition = (definition: { match: readonly { field: string }[] }): boolean => definition.match.some((clause) => clause.field === 'text');

// The server's fixed sentences for the two ways a role condition is refused.
const ROLE_NOT_AVAILABLE = 'Role is not available to the caller.';
const ROLE_CONDITIONS_UNAVAILABLE = 'Role conditions require page access policies.';

export const rolesAvailable = (catalog: FeedRoleCatalogInput): boolean =>
  catalog?.conditions.some((doc) => doc.field === 'author.roles' && doc.available) === true;

/** The catalog entry of a role ref, or `undefined` when it cannot be sent back. A hidden ref is never guessed. */
export function selectableRole(catalog: FeedRoleCatalogInput, ref: FeedFormRole): { id: string; name: string } | undefined {
  if (!rolesAvailable(catalog) || !('id' in ref)) return undefined;
  return catalog?.roles.find((role) => role.id === ref.id);
}

export const hasUnsendableRole = (row: FeedFormCondition, catalog: FeedRoleCatalogInput): boolean =>
  row.kind === 'author' && row.roles.some((ref) => !selectableRole(catalog, ref));

const namesRoles = (clause: unknown): boolean => isRecord(clause) && Array.isArray(clause.roles) && clause.roles.length > 0;

/** Whether any condition names a role, including one this screen can only keep as it was. */
export function feedFormHasRoles(form: FeedFormDefinition): boolean {
  if (form.lockedDefinition) {
    const raw = isRecord(form.rawDefinition) ? form.rawDefinition : {};
    return [raw.match, raw.exclude].some((clauses) => Array.isArray(clauses) && clauses.some(namesRoles));
  }
  return [...form.match, ...form.exclude].some((row) => (row.kind === 'author' && row.roles.length > 0) || (row.kind === 'locked' && namesRoles(row.raw)));
}

/** Role names are stored as written, so control characters are shown escaped. */
export const displayRoleName = (name: string): string => name.replace(/\p{Cc}/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

// Stand-in for a role that cannot be sent: the definition is blocked, this only keeps its shape.
const UNRESOLVED_ROLE = { id: '0'.repeat(24), name: 'unavailable' };

type MappedClause = { clause: unknown; deletedUser: boolean; hiddenRole: boolean };

/**
 * Rewrites a clause's refs: users become usernames. With `request`, roles become their current names plus
 * `expectedRoleIds`; without it they become their ids, which is what two definitions are compared by.
 */
function mapClauseRefs(clause: unknown, request?: { catalog: FeedRoleCatalogInput }): MappedClause {
  if (!isRecord(clause)) return { clause, deletedUser: false, hiddenRole: false };
  const mapped: Record<string, unknown> = { ...clause };
  let deletedUser = false;
  let hiddenRole = false;
  if (Array.isArray(clause.users)) {
    mapped.users = clause.users.map((ref: unknown) => {
      if (!isRecord(ref) || typeof ref.username !== 'string') return ref;
      if (ref.deleted === true || ref.username === '') deletedUser = true;
      return ref.username;
    });
  }
  if (Array.isArray(clause.roles)) {
    const refs = clause.roles as FeedFormRole[];
    if (request) {
      const roles = refs.map((ref) => {
        const role = isRecord(ref) ? selectableRole(request.catalog, ref) : undefined;
        hiddenRole ||= role === undefined;
        return role ?? UNRESOLVED_ROLE;
      });
      mapped.roles = roles.map((role) => role.name);
      mapped.expectedRoleIds = roles.map((role) => role.id);
    } else {
      mapped.roles = refs.map((ref: unknown) => {
        if (!isRecord(ref)) return ref;
        if (ref.hidden !== true && typeof ref.id === 'string') return ref.id;
        hiddenRole = true;
        return { hidden: true };
      });
    }
  }
  return { clause: mapped, deletedUser, hiddenRole };
}

const isRoleRef = (ref: unknown): boolean => isRecord(ref) && (ref.hidden === true || (typeof ref.id === 'string' && typeof ref.name === 'string'));

const isSubSecond = (iso: string): boolean => Date.parse(iso) % 1000 !== 0;

function formConditionOf(clause: unknown): FeedFormCondition | null {
  if (!isRecord(clause)) return null;
  const id = newConditionId();
  switch (clause.field) {
    case 'path': {
      const { op, values } = clause;
      if ((op !== 'prefix' && op !== 'exact' && op !== 'glob') || !Array.isArray(values) || !values.every((v) => typeof v === 'string')) return null;
      return { id, kind: 'path', op, values: [...(values as string[])] };
    }
    case 'depth': {
      const { min, max } = clause;
      return { id, kind: 'depth', min: min === undefined ? '' : String(min), max: max === undefined ? '' : String(max) };
    }
    case 'author':
    case 'lastUpdater': {
      const users = clause.users ?? [];
      if (!Array.isArray(users) || !users.every((u) => isRecord(u) && typeof u.id === 'string' && typeof u.username === 'string')) return null;
      const picked = {
        id,
        users: (users as FeedUserRef[]).map((u) => ({
          id: newConditionId(),
          user: { id: u.id, username: u.username, name: u.name, ...(u.deleted ? { deleted: true as const } : {}) },
        })),
        viewer: clause.viewer === true,
      };
      if (clause.field === 'lastUpdater') return { ...picked, kind: 'lastUpdater' };
      const roles = clause.roles ?? [];
      if (!Array.isArray(roles) || !roles.every(isRoleRef)) return null;
      return { ...picked, kind: 'author', roles: [...(roles as FeedFormRole[])] };
    }
    case 'createdAt':
    case 'updatedAt': {
      const { after, before } = clause;
      if (before !== undefined && (typeof before !== 'string' || isSubSecond(before))) return null;
      const base = {
        id,
        kind: clause.field,
        within: { n: '', unit: 'd' as const },
        after: '',
        before: before ?? '',
      };
      if (after === undefined) return { ...base, start: 'none' };
      if (typeof after === 'string') return isSubSecond(after) ? null : { ...base, start: 'after', after };
      if (!isRecord(after) || typeof after.within !== 'string') return null;
      const parsed = WITHIN_PATTERN.exec(after.within);
      return parsed ? { ...base, start: 'within', within: { n: parsed[1], unit: parsed[2] as 'h' | 'd' | 'w' } } : null;
    }
    case 'type': {
      const types = clause.in;
      if (!Array.isArray(types) || !types.every((t) => SearchPageTypeSchema.safeParse(t).success)) return null;
      return { id, kind: 'type', in: [...(types as SearchPageType[])] };
    }
    case 'text':
      return typeof clause.query === 'string' ? { id, kind: 'text', query: clause.query } : null;
    default:
      return null;
  }
}

const numberOrText = (value: string): number | string => (/^\d+$/.test(value) ? Number(value) : value);

/** One form row, one clause, in the same order. Role refs are still to be mapped. */
function requestClauseOf(row: FeedFormCondition): unknown {
  switch (row.kind) {
    case 'path':
      return { field: 'path', op: row.op, values: row.values.filter((v) => v.trim() !== '') };
    case 'depth':
      return {
        field: 'depth',
        ...(row.min !== '' ? { min: numberOrText(row.min) } : {}),
        ...(row.max !== '' ? { max: numberOrText(row.max) } : {}),
      };
    case 'author':
    case 'lastUpdater': {
      const usernames = row.users.flatMap((slot) => (slot.user ? [slot.user.username] : []));
      return {
        field: row.kind,
        ...(usernames.length > 0 ? { users: usernames } : {}),
        ...(row.viewer ? { viewer: true } : {}),
        ...(row.kind === 'author' && row.roles.length > 0 ? { roles: row.roles } : {}),
      };
    }
    case 'createdAt':
    case 'updatedAt': {
      const n = /^\d+$/.test(row.within.n) ? String(Number(row.within.n)) : row.within.n;
      let after: string | { within: string } | undefined;
      if (row.start === 'within') after = { within: `${n}${row.within.unit}` };
      else if (row.start === 'after' && row.after !== '') after = row.after;
      return { field: row.kind, ...(after !== undefined ? { after } : {}), ...(row.before !== '' ? { before: row.before } : {}) };
    }
    case 'type':
      return { field: 'type', in: row.in };
    case 'text':
      return { field: 'text', query: row.query };
    case 'locked':
      return row.raw;
  }
}

function toCondition(clause: unknown): FeedFormCondition {
  const mapped = mapClauseRefs(clause).clause;
  const row = formConditionOf(clause);
  if (row && stableStringify(mapClauseRefs(requestClauseOf(row)).clause) === stableStringify(mapped)) return row;
  const field = isRecord(clause) ? clause.field : undefined;
  return {
    id: newConditionId(),
    kind: 'locked',
    raw: structuredClone(clause),
    reason: typeof field === 'string' && KNOWN_FIELDS.has(field) ? 'unsupported' : 'unknown',
  };
}

const clausesOf = (definition: unknown): unknown[] => {
  if (!isRecord(definition)) return [];
  return [...(Array.isArray(definition.match) ? definition.match : []), ...(Array.isArray(definition.exclude) ? definition.exclude : [])];
};

// A definition this build cannot rewrite as a whole without dropping or changing something.
function isLockedDefinition(definition: FeedResponseDefinition): boolean {
  const raw = definition as unknown as Record<string, unknown>;
  return (
    raw.schemaVersion !== FEED_SCHEMA_VERSION ||
    stableStringify(raw.sort) !== stableStringify(SORT) ||
    !Array.isArray(raw.match) ||
    (raw.exclude !== undefined && !Array.isArray(raw.exclude)) ||
    Object.keys(raw).some((key) => !DEFINITION_KEYS.has(key))
  );
}

export function toFeedFormDefinition(definition: FeedResponseDefinition): FeedDefinitionConversion {
  const refs = clausesOf(definition).map((clause) => mapClauseRefs(clause));
  const locked = isLockedDefinition(definition);
  const form: FeedFormDefinition = {
    schemaVersion: FEED_SCHEMA_VERSION,
    sort: { ...SORT },
    match: locked ? [] : definition.match.map(toCondition),
    exclude: locked ? [] : (definition.exclude ?? []).map(toCondition),
    lockedDefinition: locked,
    ...(locked ? { rawDefinition: structuredClone(definition) } : {}),
  };
  return {
    definition: form,
    lockedCount: [...form.match, ...form.exclude].filter((row) => row.kind === 'locked').length,
    hasDeletedUser: refs.some((r) => r.deletedUser),
    hasHiddenRole: refs.some((r) => r.hiddenRole),
  };
}

export function toFeedRequestDefinition(
  form: FeedFormDefinition,
  catalog: FeedRoleCatalogInput,
): {
  definition: FeedDefinition;
  lockedCount: number;
  blockedByDeletedUser: boolean;
  blockedByHiddenRole: boolean;
  /** Something that cannot be saved again sits in a clause that can only be removed. */
  blockedInLockedRow: boolean;
} {
  let blockedByDeletedUser = false;
  let blockedByHiddenRole = false;
  let blockedInLockedRow = false;
  const inspect = (clause: unknown, locked: boolean) => {
    const mapped = mapClauseRefs(clause, { catalog });
    blockedByDeletedUser ||= mapped.deletedUser;
    blockedByHiddenRole ||= mapped.hiddenRole;
    blockedInLockedRow ||= locked && (mapped.deletedUser || mapped.hiddenRole);
    return mapped.clause;
  };

  let definition: FeedDefinition;
  let lockedCount = 0;
  if (form.lockedDefinition) {
    const raw = isRecord(form.rawDefinition) ? form.rawDefinition : {};
    definition = {
      ...raw,
      ...(Array.isArray(raw.match) ? { match: raw.match.map((clause) => inspect(clause, true)) } : {}),
      ...(Array.isArray(raw.exclude) ? { exclude: raw.exclude.map((clause) => inspect(clause, true)) } : {}),
    } as unknown as FeedDefinition;
  } else {
    const toClause = (row: FeedFormCondition): FeedCondition => {
      if (row.kind === 'locked') lockedCount += 1;
      blockedByDeletedUser ||= hasGoneUser(row);
      return inspect(requestClauseOf(row), row.kind === 'locked') as FeedCondition;
    };
    const match = form.match.map(toClause);
    const exclude = form.exclude.map(toClause);
    definition = { schemaVersion: FEED_SCHEMA_VERSION, match, ...(exclude.length > 0 ? { exclude } : {}), sort: { ...SORT } };
  }
  return { definition, lockedCount, blockedByDeletedUser, blockedByHiddenRole, blockedInLockedRow };
}

/** What makes two editable definitions the same conditions: role names and their visibility do not. */
const comparisonKey = (form: FeedFormDefinition): string =>
  stableStringify([form.match, form.exclude].map((rows) => rows.map((row) => mapClauseRefs(requestClauseOf(row)).clause)));

export type FeedFormFields = FieldsInput;

export function toFeedAudienceForm(audience: FeedAudience | undefined): FeedAudienceForm {
  return {
    users: (audience?.users ?? []).map((user) => ({
      id: newConditionId(),
      user: { id: user.id, username: user.username, name: user.name, ...(user.deleted ? { deleted: true as const } : {}) },
    })),
    roles: [...(audience?.roles ?? [])],
  };
}

const audienceUsers = (audience: FeedAudienceForm): FeedFormUser[] => audience.users.flatMap((slot) => (slot.user ? [slot.user] : []));

const audienceSize = (audience: FeedAudienceForm): number => audienceUsers(audience).length + audience.roles.length;

/** Whether the audience names someone or something that cannot be written back: a deleted person or a hidden role. */
export const hasUnsendableAudience = (audience: FeedAudienceForm, catalog: FeedRoleCatalogInput): boolean =>
  audienceUsers(audience).some(isGoneUser) || audience.roles.some((ref) => !selectableRole(catalog, ref));

// Ids only, in no order: who the feed is shared with is a set.
const audienceKey = (audience: FeedAudienceForm) => ({
  users: audienceUsers(audience)
    .map((user) => user.id)
    .sort(),
  roles: audience.roles.map((ref) => ('id' in ref ? ref.id : 'hidden')).sort(),
});

/** What is sent for an audience. A save holding an unsendable entry is stopped before this is sent. */
function audienceRequest(audience: FeedAudienceForm, catalog: FeedRoleCatalogInput): FeedAudienceRequest {
  const roles = audience.roles.map((ref) => selectableRole(catalog, ref) ?? UNRESOLVED_ROLE);
  return {
    users: audienceUsers(audience).map((user) => user.username),
    roles: roles.map((role) => role.name),
    ...(roles.length > 0 ? { expectedRoleIds: roles.map((role) => role.id) } : {}),
  };
}

/** What makes two states of the form send the same feed. A locked definition is compared as the server sent it. */
export const feedFormKey = (fields: FeedFormFields, form: FeedFormDefinition): string =>
  stableStringify([
    fields.name,
    descriptionOf(fields.description),
    fields.visibility,
    // Only a restricted feed sends its audience, so under another visibility a changed audience is not a change.
    fields.visibility === 'restricted' ? audienceKey(fields.audience) : null,
    form.lockedDefinition ? form.rawDefinition : comparisonKey(form),
  ]);

/** Whether a row holds something that cannot be written back: a deleted or hidden reference, or a keyword this wiki cannot evaluate. */
export function isUnsendableFeedRow(row: FeedFormCondition, catalog: FeedRoleCatalogInput, keywordBlocked: boolean): boolean {
  switch (row.kind) {
    case 'text':
      return keywordBlocked;
    case 'author':
    case 'lastUpdater':
      return hasGoneUser(row) || hasUnsendableRole(row, catalog);
    case 'locked': {
      const mapped = mapClauseRefs(row.raw, { catalog });
      return mapped.deletedUser || mapped.hiddenRole || (keywordBlocked && isRecord(row.raw) && row.raw.field === 'text');
    }
    default:
      return false;
  }
}

const exceedsDefinitionSize = (definition: FeedDefinition, limits: FeedLimits): boolean =>
  new TextEncoder().encode(JSON.stringify(definition)).length > limits.maxDefinitionBytes;

function rowMessage(row: FeedFormCondition, limits: FeedLimits): string {
  switch (row.kind) {
    case 'path':
      return m['feeds.validation.path']({ max: limits.maxPathValueLength });
    case 'author':
    case 'lastUpdater':
      return m['feeds.validation.people']();
    case 'createdAt':
    case 'updatedAt':
      return m['feeds.validation.time']();
    case 'depth':
      return m['feeds.validation.depth']({ maxDepth: limits.maxDepth });
    case 'type':
      return m['feeds.validation.type']();
    case 'text':
      return m['feeds.validation.keyword']({ max: limits.maxTextQueryLength });
    case 'locked':
      return m['feeds.validation.condition']();
  }
}

function isValidPathValue(value: string, op: FeedPathOp, limits: FeedLimits): boolean {
  if (value.length > limits.maxPathValueLength || !isWellFormedFeedPath(value)) return false;
  if (value.replace(/\/$/, '').split('/').length - 1 > limits.maxPathSegments) return false;
  return op === 'glob' ? value.split('/').every((segment) => segment === '*' || !segment.includes('*')) : !value.includes('*');
}

function validateRow(row: FeedFormCondition, limits: FeedLimits): string | null {
  switch (row.kind) {
    case 'path': {
      const values = row.values.filter((v) => v.trim() !== '');
      if (values.length === 0) return m['feeds.builder.condition_values_required']();
      if (values.length > limits.maxValuesPerCondition || !values.every((v) => isValidPathValue(v, row.op, limits))) return rowMessage(row, limits);
      return null;
    }
    case 'author':
    case 'lastUpdater': {
      const count = row.users.filter((slot) => slot.user).length;
      const roles = row.kind === 'author' ? row.roles.length : 0;
      if (count === 0 && roles === 0 && !row.viewer) {
        return row.kind === 'author' ? m['feeds.builder.condition_author_required']() : m['feeds.builder.condition_users_required']();
      }
      return count > limits.maxValuesPerCondition || roles > limits.maxValuesPerCondition ? rowMessage(row, limits) : null;
    }
    case 'createdAt':
    case 'updatedAt': {
      if (row.start === 'none' && row.before === '') return m['feeds.builder.condition_time_required']();
      if (row.start === 'after' && row.after === '') return m['feeds.builder.condition_time_required']();
      if (row.start === 'within') {
        const n = Number(row.within.n);
        if (!/^\d+$/.test(row.within.n) || n < 1 || n > limits.maxWithinDays) return rowMessage(row, limits);
      }
      if (row.start === 'after' && row.before !== '' && Date.parse(row.after) >= Date.parse(row.before)) return rowMessage(row, limits);
      return null;
    }
    case 'depth': {
      if (row.min === '' && row.max === '') return m['feeds.builder.condition_depth_required']();
      const inRange = (value: string) => value === '' || (/^\d+$/.test(value) && Number(value) <= limits.maxDepth);
      if (!inRange(row.min) || !inRange(row.max)) return rowMessage(row, limits);
      if (row.max === '' && Number(row.min) < 1) return m['feeds.builder.condition_depth_required']();
      return row.min !== '' && row.max !== '' && Number(row.min) > Number(row.max) ? rowMessage(row, limits) : null;
    }
    case 'type':
      return row.in.length === 0 ? m['feeds.builder.condition_type_required']() : null;
    case 'text':
      if (row.query.trim() === '') return m['feeds.builder.condition_values_required']();
      return FeedTextConditionSchema.safeParse({ field: 'text', query: row.query }).success ? null : rowMessage(row, limits);
    case 'locked':
      return null;
  }
}

function validateDefinition(form: FeedFormDefinition, limits: FeedLimits, available: readonly FeedSchemaConditionDoc[], catalog: FeedRoleCatalogInput) {
  const rowErrors: Record<string, string> = {};
  const formErrors: string[] = [];
  const rows = [...form.match, ...form.exclude];

  if (form.match.length === 0) formErrors.push(m['feeds.builder.condition_required']());
  if (rows.length > limits.maxConditions) formErrors.push(m['feeds.builder.condition_too_many']({ max: limits.maxConditions }));

  const firstKeyword = form.match.find((row) => row.kind === 'text');
  for (const row of rows) {
    if (row.kind === 'locked') continue;
    const unavailable = available.some((doc) => doc.field === row.kind && !doc.available);
    let message: string | null;
    if (row.kind === 'text' && row !== firstKeyword) message = m['feeds.builder.keyword_duplicate']();
    else if (row.kind === 'text' && unavailable) message = keywordStateOf(available).unavailableReason ?? null;
    else message = unavailable ? m['feeds.validation.condition']() : validateRow(row, limits);
    if (!message && hasUnsendableRole(row, catalog)) message = m['feeds.validation.role_unavailable']();
    if (message) rowErrors[row.id] = message;
  }

  const { definition } = toFeedRequestDefinition(form, catalog);
  // A deleted user is reported by its own banner, not as an invalid value.
  const withPlaceholders = JSON.parse(JSON.stringify(definition), (key, value) =>
    key === 'users' && Array.isArray(value) ? value.map((v) => (v === '' ? 'deleted' : v)) : value,
  );
  if (exceedsDefinitionSize(definition, limits)) {
    formErrors.push(m['feeds.validation.definition_size']());
  }
  const parsed = FeedDefinitionSchema.safeParse(withPlaceholders);
  if (!parsed.success) {
    let unmapped = false;
    for (const issue of parsed.error.issues) {
      const [section, index] = issue.path;
      if ((section === 'match' || section === 'exclude') && typeof index === 'number') {
        const row = form[section][index];
        // A locked clause may come from a newer server, which stays the authority over it.
        if (row && row.kind !== 'locked') rowErrors[row.id] ??= rowMessage(row, limits);
      } else {
        unmapped = true;
      }
    }
    if (unmapped && formErrors.length === 0 && Object.keys(rowErrors).length === 0) formErrors.push(m['feeds.validation.generic']());
  }
  return { rowErrors, formErrors };
}

function validateFields(fields: FieldsInput, limits: FeedLimits): FeedLocalizedValidation['fieldErrors'] {
  const errors: FeedLocalizedValidation['fieldErrors'] = {};
  if (fields.name.trim() === '') errors.name = m['feeds.builder.required']();
  else if (fields.name.length > limits.maxNameLength) errors.name = m['feeds.builder.max_length']({ max: limits.maxNameLength });
  else if (!FeedNameSchema.safeParse(fields.name).success) errors.name = m['feeds.validation.name']({ max: limits.maxNameLength });

  if (fields.description.trim() !== '') {
    if (fields.description.length > limits.maxDescriptionLength) errors.description = m['feeds.builder.max_length']({ max: limits.maxDescriptionLength });
    else if (!FeedDescriptionSchema.safeParse(fields.description).success) {
      errors.description = m['feeds.validation.description']({ max: limits.maxDescriptionLength });
    }
  }
  if (fields.visibility === 'restricted') {
    const size = audienceSize(fields.audience);
    if (size === 0) errors.audience = m['feeds.validation.audience_required']();
    else if (size > limits.maxAudience) errors.audience = m['feeds.validation.audience_too_many']({ max: limits.maxAudience });
  }
  return errors;
}

/**
 * `options.fields` carries the name, description, visibility and audience, which the form definition does not hold.
 * `detailsOnly` checks only those, for a save that leaves the definition alone.
 */
export function validateFeedForm(
  form: FeedFormDefinition,
  limits: FeedLimits,
  available: readonly FeedSchemaConditionDoc[],
  catalog: FeedRoleCatalogInput,
  options?: { detailsOnly?: boolean; fields?: FieldsInput },
): { valid: boolean; fieldErrors: FeedLocalizedValidation['fieldErrors']; rowErrors: Record<string, string>; formErrors: string[] } {
  const fieldErrors = options?.fields ? validateFields(options.fields, limits) : {};
  const { rowErrors, formErrors } =
    options?.detailsOnly || form.lockedDefinition ? { rowErrors: {}, formErrors: [] as string[] } : validateDefinition(form, limits, available, catalog);
  const valid = Object.keys(fieldErrors).length === 0 && Object.keys(rowErrors).length === 0 && formErrors.length === 0;
  return { valid, fieldErrors, rowErrors, formErrors };
}

export const descriptionOf = (description: string): string | null => (description.trim() === '' ? null : description);

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- `limits` belongs to the public signature
export function buildCreateFeedPayload(form: FeedFormDefinition, fields: FieldsInput, _limits: FeedLimits, catalog: FeedRoleCatalogInput): CreateFeedRequest {
  const description = descriptionOf(fields.description);
  return {
    name: fields.name,
    ...(description !== null ? { description } : {}),
    visibility: fields.visibility,
    ...(fields.visibility === 'restricted' ? { audience: audienceRequest(fields.audience, catalog) } : {}),
    definition: toFeedRequestDefinition(form, catalog).definition,
  };
}

/** The definition to send, or null when this wiki or this reader cannot send it, so the saved one stays. */
function sendableDefinition(form: FeedFormDefinition, catalog: FeedRoleCatalogInput, keywordBlocked: boolean): FeedDefinition | null {
  if (form.lockedDefinition) return null;
  const next = toFeedRequestDefinition(form, catalog);
  return keywordBlocked || next.blockedByDeletedUser || next.blockedByHiddenRole ? null : next.definition;
}

/** Everything the form shows, changed or not: replacing a newer copy must not keep any of its changes. */
export function buildOverwriteFeedPayload(
  form: FeedFormDefinition,
  fields: FieldsInput,
  _limits: FeedLimits,
  catalog: FeedRoleCatalogInput,
  keywordBlocked = false,
): UpdateFeedRequest {
  const definition = sendableDefinition(form, catalog, keywordBlocked);
  return {
    name: fields.name,
    description: descriptionOf(fields.description),
    visibility: fields.visibility,
    ...(fields.visibility === 'restricted' ? { audience: audienceRequest(fields.audience, catalog) } : {}),
    ...(definition ? { definition } : {}),
  };
}

export function buildUpdateFeedPayload(
  initial: { name: string; description: string | null; visibility: FeedVisibility; audience: FeedAudienceForm; definition: FeedResponseDefinition },
  form: FeedFormDefinition,
  fields: FieldsInput,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- `limits` belongs to the public signature
  _limits: FeedLimits,
  catalog: FeedRoleCatalogInput,
  /** The definition holds a keyword this wiki cannot evaluate, so it is left as saved. */
  keywordBlocked = false,
): UpdateFeedRequest | null {
  const payload: UpdateFeedRequest = {};
  if (fields.name !== initial.name) payload.name = fields.name;
  const description = descriptionOf(fields.description);
  if (description !== initial.description) payload.description = description;
  if (fields.visibility !== initial.visibility) payload.visibility = fields.visibility;
  if (
    fields.visibility === 'restricted' &&
    (initial.visibility !== 'restricted' || stableStringify(audienceKey(fields.audience)) !== stableStringify(audienceKey(initial.audience)))
  ) {
    payload.audience = audienceRequest(fields.audience, catalog);
  }

  const definition = sendableDefinition(form, catalog, keywordBlocked);
  if (definition && comparisonKey(form) !== comparisonKey(toFeedFormDefinition(initial.definition).definition)) payload.definition = definition;
  return Object.keys(payload).length > 0 ? payload : null;
}

export function parseFeedValidationDetails(details: ValidationErrorDetails): FeedValidationIssue[] {
  const fieldIssues = Object.entries(details.fieldErrors).flatMap(([topKey, messages]) =>
    messages.map((raw): FeedValidationIssue => {
      const separator = raw.indexOf(': ');
      const head = separator === -1 ? '' : raw.slice(0, separator);
      const segments = head.split('.');
      return segments[0] === topKey ? { topKey, path: segments, message: raw.slice(separator + 2) } : { topKey, path: [topKey], message: raw };
    }),
  );
  return [...fieldIssues, ...details.formErrors.map((message): FeedValidationIssue => ({ topKey: '', path: [], message }))];
}

const roleIssueCopy = (message: string): string | undefined => {
  if (message === ROLE_NOT_AVAILABLE) return m['feeds.validation.role_unavailable']();
  return message === ROLE_CONDITIONS_UNAVAILABLE ? m['feeds.view.degraded_role_legacy']() : undefined;
};

// The server's fixed sentences for an audience refused as a whole.
function audienceIssueCopy(kind: string | undefined, message: string, limits: FeedLimits): string {
  if (kind === 'users') return m['feeds.validation.people']();
  if (kind === 'roles') return roleIssueCopy(message) ?? m['feeds.validation.generic']();
  if (message === 'needs at least one user or role') return m['feeds.validation.audience_required']();
  if (message === 'only for a restricted feed') return m['feeds.validation.audience_only_restricted']();
  return m['feeds.validation.audience_too_many']({ max: limits.maxAudience });
}

/** A preview or save 400 that a fresh role list may resolve. */
export const hasUnavailableRoleIssue = (issues: readonly FeedValidationIssue[]): boolean => issues.some((issue) => issue.message === ROLE_NOT_AVAILABLE);

/** Whether a 400 says this wiki cannot evaluate role conditions at all. */
export const isRoleConditionsUnavailable = (fieldErrors: ValidationErrorDetails['fieldErrors'] | undefined): boolean =>
  parseFeedValidationDetails({ fieldErrors: fieldErrors ?? {}, formErrors: [] }).some(
    ({ path, message }) => path.at(-1) === 'roles' && message === ROLE_CONDITIONS_UNAVAILABLE,
  );

export function localizeFeedValidationErrors(
  issues: readonly FeedValidationIssue[],
  form: FeedFormDefinition,
  limits: FeedLimits,
  ownCount: number,
  catalog: FeedRoleCatalogInput,
  keywordUnavailableCode?: string,
): FeedLocalizedValidation {
  const formErrors = new Set<string>();
  const fieldErrors: FeedLocalizedValidation['fieldErrors'] = {};
  const rowErrors: Record<string, string> = {};

  const definitionMessage = (): string => {
    if (form.match.length === 0) return m['feeds.builder.condition_required']();
    if (form.match.length + form.exclude.length > limits.maxConditions) return m['feeds.validation.condition_count']({ max: limits.maxConditions });
    const { definition } = toFeedRequestDefinition(form, catalog);
    if (exceedsDefinitionSize(definition, limits)) return m['feeds.validation.definition_size']();
    return m['feeds.validation.generic']();
  };

  for (const { topKey, path, message } of issues) {
    if (path.length === 0) {
      formErrors.add(
        ownCount >= limits.maxFeedsPerOwner ? m['feeds.validation.too_many_feeds']({ max: limits.maxFeedsPerOwner }) : m['feeds.validation.generic'](),
      );
    } else if (topKey === 'name') {
      fieldErrors.name = m['feeds.validation.name']({ max: limits.maxNameLength });
    } else if (topKey === 'description') {
      fieldErrors.description = m['feeds.validation.description']({ max: limits.maxDescriptionLength });
    } else if (topKey === 'visibility') {
      fieldErrors.visibility = m['feeds.validation.visibility']();
    } else if (topKey === 'audience') {
      fieldErrors.audience = audienceIssueCopy(path[1], message, limits);
    } else if (topKey === 'definition') {
      const [, section, index] = path;
      const row = (section === 'match' || section === 'exclude') && /^\d+$/.test(index ?? '') ? form[section][Number(index)] : undefined;
      const keywordReason = row?.kind === 'text' ? keywordUnavailableReason(keywordUnavailableCode) : undefined;
      if (row) rowErrors[row.id] = keywordReason ?? roleIssueCopy(message) ?? rowMessage(row, limits);
      else fieldErrors.definition = roleIssueCopy(message) ?? definitionMessage();
    } else if (topKey === 'cursor' || topKey === 'limit') {
      formErrors.add(m['feeds.validation.preview_query']());
    } else {
      formErrors.add(m['feeds.validation.generic']());
    }
  }
  return { formErrors: [...formErrors], fieldErrors, rowErrors };
}

export function describeFeedDefinition(definition: FeedResponseDefinition): FeedDefinitionView {
  const { definition: form } = toFeedFormDefinition(definition);
  // Form rows and response clauses share their index.
  const viewRow = (row: FeedFormCondition, clause: unknown): FeedDefinitionViewRow => {
    const source = clause as Record<string, unknown>;
    switch (row.kind) {
      case 'path':
        return { kind: 'path', op: row.op, values: row.values };
      case 'depth':
        return {
          kind: 'depth',
          ...(row.min !== '' ? { min: Number(row.min) } : {}),
          ...(row.max !== '' ? { max: Number(row.max) } : {}),
        };
      case 'author':
      case 'lastUpdater':
        return {
          kind: row.kind,
          users: (source.users ?? []) as FeedUserRef[],
          ...(row.kind === 'author' && row.roles.length > 0 ? { roles: row.roles } : {}),
          ...(row.viewer ? { viewer: true as const } : {}),
        };
      case 'createdAt':
      case 'updatedAt':
        return {
          kind: row.kind,
          ...(source.after !== undefined ? { after: source.after as string | { within: string } } : {}),
          ...(source.before !== undefined ? { before: source.before as string } : {}),
        };
      case 'type':
        return { kind: 'type', in: row.in };
      case 'text':
        return { kind: 'text', query: row.query };
      case 'locked':
        return { kind: 'locked' };
    }
  };
  return {
    match: form.match.map((row, i) => viewRow(row, definition.match[i])),
    exclude: form.exclude.map((row, i) => viewRow(row, definition.exclude?.[i])),
    lockedDefinition: form.lockedDefinition,
  };
}

const pad = (value: number, length = 2) => String(value).padStart(length, '0');

/** An ISO instant as a `datetime-local` value (with seconds) in the browser's time zone. */
export function toLocalDateTimeInput(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const day = `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** A `datetime-local` value, read in the browser's time zone, as `YYYY-MM-DDTHH:mm:ssZ`; `''` when incomplete. */
export function fromLocalDateTimeInput(value: string): string {
  const parts = LOCAL_DATE_TIME_PATTERN.exec(value);
  if (!parts) return '';
  const [year, month, day, hour, minute, second] = parts.slice(1).map((part) => Number(part ?? 0));
  const date = new Date(2000, 0, 1, hour, minute, second);
  date.setFullYear(year, month - 1, day);
  if (date.getMonth() !== month - 1 || date.getDate() !== day) return '';
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * The server names the clauses it could not evaluate (`match.0`, `exclude.1.roles`); each becomes one of this wiki's
 * own sentences.
 */
export function describeDegradedClauses(
  definition: { match: readonly { field: string }[]; exclude?: readonly { field: string }[] },
  clauses: readonly string[],
  roleConditionsUnavailable = false,
): string[] {
  const messages = clauses.map((path) => {
    const [section, index, ...rest] = path.split('.');
    if (rest.includes('roles')) return roleConditionsUnavailable ? m['feeds.view.degraded_role_legacy']() : m['feeds.view.degraded_role']();
    const clause = section === 'match' || section === 'exclude' ? definition[section]?.[Number(index)] : undefined;
    return clause?.field === 'text' ? m['feeds.view.degraded_keyword']() : m['feeds.view.degraded_generic']();
  });
  return [...new Set(messages)];
}
