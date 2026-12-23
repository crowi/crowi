import {
  type CreateFeedRequest,
  FEED_SCHEMA_VERSION,
  type FeedCondition,
  type FeedDefinition,
  FeedDefinitionSchema,
  FeedDescriptionSchema,
  FeedNameSchema,
  type FeedPathOp,
  type FeedResponseDefinition,
  type FeedSchemaConditionDoc,
  type FeedSchemaResponse,
  type FeedUserRef,
  type FeedVisibility,
  isWellFormedFeedPath,
  type SearchPageType,
  SearchPageTypeSchema,
  type UpdateFeedRequest,
} from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';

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

export type FeedFormCondition =
  | { id: string; kind: 'path'; op: FeedPathOp; values: string[] }
  | { id: string; kind: 'depth'; min: string; max: string }
  | { id: string; kind: 'author' | 'lastUpdater'; users: FeedFormUserSlot[]; viewer: boolean }
  | {
      id: string;
      kind: 'createdAt' | 'updatedAt';
      start: 'none' | 'within' | 'after';
      within: { n: string; unit: 'h' | 'd' | 'w' };
      after: string;
      before: string;
    }
  | { id: string; kind: 'type'; in: SearchPageType[] }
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
  | { kind: 'author' | 'lastUpdater'; users: FeedUserRef[]; viewer?: true }
  | { kind: 'createdAt' | 'updatedAt'; after?: string | { within: string }; before?: string }
  | { kind: 'type'; in: SearchPageType[] }
  | { kind: 'locked' };

export type FeedDefinitionView = {
  match: FeedDefinitionViewRow[];
  exclude: FeedDefinitionViewRow[];
  lockedDefinition: boolean;
};

export type FeedLocalizedValidation = {
  formErrors: string[];
  fieldErrors: { name?: string; description?: string; visibility?: string; definition?: string };
  rowErrors: Record<string, string>;
};

type FeedLimits = FeedSchemaResponse['limits'];
type FieldsInput = { name: string; description: string; visibility: FeedVisibility };

const SORT = { by: 'updatedAt', dir: 'desc' } as const;
const DEFINITION_KEYS = new Set(['schemaVersion', 'match', 'exclude', 'sort']);
const KNOWN_FIELDS = new Set(['path', 'depth', 'author', 'lastUpdater', 'createdAt', 'updatedAt', 'type']);
const WITHIN_PATTERN = /^([0-9]+)([hdw])$/;
const LOCAL_DATE_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.0{1,3})?)?$/;

let conditionSequence = 0;

export function newConditionId(): string {
  conditionSequence += 1;
  return `condition-${conditionSequence}`;
}

/** A picked user who can no longer be written back into a definition. */
export const isGoneUser = (user: FeedFormUser): boolean => user.deleted === true || user.username === '';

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

type MappedClause = { clause: unknown; deletedUser: boolean; hiddenRole: boolean };

/** Writes a response clause in the request shape: user refs become usernames and role refs become names. */
function mapClauseRefs(clause: unknown): MappedClause {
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
    mapped.roles = clause.roles.map((ref: unknown) => {
      if (!isRecord(ref)) return ref;
      if (ref.hidden === true || typeof ref.name !== 'string') {
        hiddenRole = true;
        return ref;
      }
      return ref.name;
    });
  }
  return { clause: mapped, deletedUser, hiddenRole };
}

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
      return {
        id,
        kind: clause.field,
        users: (users as FeedUserRef[]).map((u) => ({
          id: newConditionId(),
          user: { id: u.id, username: u.username, name: u.name, ...(u.deleted ? { deleted: true as const } : {}) },
        })),
        viewer: clause.viewer === true,
      };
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
    default:
      return null;
  }
}

const numberOrText = (value: string): number | string => (/^\d+$/.test(value) ? Number(value) : value);

/** One form row, one request clause, in the same order. */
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
      return { field: row.kind, ...(usernames.length > 0 ? { users: usernames } : {}), ...(row.viewer ? { viewer: true } : {}) };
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
    case 'locked':
      return mapClauseRefs(row.raw).clause;
  }
}

function toCondition(clause: unknown): FeedFormCondition {
  const mapped = mapClauseRefs(clause).clause;
  const row = formConditionOf(clause);
  if (row && stableStringify(requestClauseOf(row)) === stableStringify(mapped)) return row;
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
  const refs = clausesOf(definition).map(mapClauseRefs);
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

export function toFeedRequestDefinition(form: FeedFormDefinition): {
  definition: FeedDefinition;
  lockedCount: number;
  blockedByDeletedUser: boolean;
  blockedByHiddenRole: boolean;
} {
  let blockedByDeletedUser = false;
  let blockedByHiddenRole = false;
  const inspect = (clause: unknown) => {
    const mapped = mapClauseRefs(clause);
    blockedByDeletedUser ||= mapped.deletedUser;
    blockedByHiddenRole ||= mapped.hiddenRole;
    return mapped.clause;
  };

  let definition: FeedDefinition;
  let lockedCount = 0;
  if (form.lockedDefinition) {
    const raw = isRecord(form.rawDefinition) ? form.rawDefinition : {};
    definition = {
      ...raw,
      ...(Array.isArray(raw.match) ? { match: raw.match.map(inspect) } : {}),
      ...(Array.isArray(raw.exclude) ? { exclude: raw.exclude.map(inspect) } : {}),
    } as unknown as FeedDefinition;
  } else {
    const toClause = (row: FeedFormCondition): FeedCondition => {
      if (row.kind === 'locked') {
        lockedCount += 1;
        return inspect(row.raw) as FeedCondition;
      }
      if (row.kind === 'author' || row.kind === 'lastUpdater') {
        blockedByDeletedUser ||= row.users.some((slot) => slot.user !== null && isGoneUser(slot.user));
      }
      return requestClauseOf(row) as FeedCondition;
    };
    const match = form.match.map(toClause);
    const exclude = form.exclude.map(toClause);
    definition = { schemaVersion: FEED_SCHEMA_VERSION, match, ...(exclude.length > 0 ? { exclude } : {}), sort: { ...SORT } };
  }
  return { definition, lockedCount, blockedByDeletedUser, blockedByHiddenRole };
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
      if (count === 0 && !row.viewer) return m['feeds.builder.condition_users_required']();
      return count > limits.maxValuesPerCondition ? rowMessage(row, limits) : null;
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
    case 'locked':
      return null;
  }
}

function validateDefinition(form: FeedFormDefinition, limits: FeedLimits, available: readonly FeedSchemaConditionDoc[]) {
  const rowErrors: Record<string, string> = {};
  const formErrors: string[] = [];
  const rows = [...form.match, ...form.exclude];

  if (form.match.length === 0) formErrors.push(m['feeds.builder.condition_required']());
  if (rows.length > limits.maxConditions) formErrors.push(m['feeds.builder.condition_too_many']({ max: limits.maxConditions }));

  for (const row of rows) {
    if (row.kind === 'locked') continue;
    const unavailable = available.some((doc) => doc.field === row.kind && !doc.available);
    const message = unavailable ? m['feeds.validation.condition']() : validateRow(row, limits);
    if (message) rowErrors[row.id] = message;
  }

  const { definition } = toFeedRequestDefinition(form);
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
  return errors;
}

/**
 * `options.fields` carries the name, description and visibility, which the form definition does not hold.
 * `detailsOnly` checks only those, for a save that leaves the definition alone.
 */
export function validateFeedForm(
  form: FeedFormDefinition,
  limits: FeedLimits,
  available: readonly FeedSchemaConditionDoc[],
  options?: { detailsOnly?: boolean; fields?: FieldsInput },
): { valid: boolean; fieldErrors: FeedLocalizedValidation['fieldErrors']; rowErrors: Record<string, string>; formErrors: string[] } {
  const fieldErrors = options?.fields ? validateFields(options.fields, limits) : {};
  const { rowErrors, formErrors } =
    options?.detailsOnly || form.lockedDefinition ? { rowErrors: {}, formErrors: [] as string[] } : validateDefinition(form, limits, available);
  const valid = Object.keys(fieldErrors).length === 0 && Object.keys(rowErrors).length === 0 && formErrors.length === 0;
  return { valid, fieldErrors, rowErrors, formErrors };
}

const descriptionOf = (description: string): string | null => (description.trim() === '' ? null : description);

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- `limits` belongs to the public signature
export function buildCreateFeedPayload(form: FeedFormDefinition, fields: FieldsInput, _limits: FeedLimits): CreateFeedRequest {
  const description = descriptionOf(fields.description);
  return {
    name: fields.name,
    ...(description !== null ? { description } : {}),
    visibility: fields.visibility,
    definition: toFeedRequestDefinition(form).definition,
  };
}

export function buildUpdateFeedPayload(
  initial: { name: string; description: string | null; visibility: FeedVisibility; definition: FeedResponseDefinition },
  form: FeedFormDefinition,
  fields: FieldsInput,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- `limits` belongs to the public signature
  _limits: FeedLimits,
): UpdateFeedRequest | null {
  const payload: UpdateFeedRequest = {};
  if (fields.name !== initial.name) payload.name = fields.name;
  const description = descriptionOf(fields.description);
  if (description !== initial.description) payload.description = description;
  if (fields.visibility !== initial.visibility) payload.visibility = fields.visibility;

  if (!form.lockedDefinition) {
    const next = toFeedRequestDefinition(form);
    if (!next.blockedByDeletedUser && !next.blockedByHiddenRole) {
      const before = toFeedRequestDefinition(toFeedFormDefinition(initial.definition).definition).definition;
      if (serializeFeedDefinition(next.definition) !== serializeFeedDefinition(before)) payload.definition = next.definition;
    }
  }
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

export function localizeFeedValidationErrors(
  issues: readonly FeedValidationIssue[],
  form: FeedFormDefinition,
  limits: FeedLimits,
  ownCount: number,
): FeedLocalizedValidation {
  const formErrors = new Set<string>();
  const fieldErrors: FeedLocalizedValidation['fieldErrors'] = {};
  const rowErrors: Record<string, string> = {};

  const definitionMessage = (): string => {
    if (form.match.length === 0) return m['feeds.builder.condition_required']();
    if (form.match.length + form.exclude.length > limits.maxConditions) return m['feeds.validation.condition_count']({ max: limits.maxConditions });
    const { definition } = toFeedRequestDefinition(form);
    if (exceedsDefinitionSize(definition, limits)) return m['feeds.validation.definition_size']();
    return m['feeds.validation.generic']();
  };

  for (const { topKey, path } of issues) {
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
    } else if (topKey === 'definition') {
      const [, section, index] = path;
      const row = (section === 'match' || section === 'exclude') && /^\d+$/.test(index ?? '') ? form[section][Number(index)] : undefined;
      if (row) rowErrors[row.id] = rowMessage(row, limits);
      else fieldErrors.definition = definitionMessage();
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
        return { kind: row.kind, users: (source.users ?? []) as FeedUserRef[], ...(row.viewer ? { viewer: true as const } : {}) };
      case 'createdAt':
      case 'updatedAt':
        return {
          kind: row.kind,
          ...(source.after !== undefined ? { after: source.after as string | { within: string } } : {}),
          ...(source.before !== undefined ? { before: source.before as string } : {}),
        };
      case 'type':
        return { kind: 'type', in: row.in };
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
): string[] {
  const messages = clauses.map((path) => {
    const [section, index, ...rest] = path.split('.');
    if (rest.includes('roles')) return m['feeds.view.degraded_role']();
    const clause = section === 'match' || section === 'exclude' ? definition[section]?.[Number(index)] : undefined;
    return clause?.field === 'text' ? m['feeds.view.degraded_keyword']() : m['feeds.view.degraded_generic']();
  });
  return [...new Set(messages)];
}
