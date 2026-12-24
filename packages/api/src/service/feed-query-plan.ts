import { type FeedCondition, type FeedDefinition, FeedTextConditionSchema } from '@crowi/api-contract';

import { isValidObjectId } from 'src/util/object-id';
import type { FeedPageType } from 'src/util/page-type';

type StoredFeedCondition = Exclude<FeedCondition, { field: 'author' }> | Omit<Extract<FeedCondition, { field: 'author' }>, 'expectedRoleIds'>;

/** A definition as stored: every user and role reference is an id, and the request-only `expectedRoleIds` is gone. */
export type StoredFeedDefinition = Omit<FeedDefinition, 'match' | 'exclude'> & { match: StoredFeedCondition[]; exclude?: StoredFeedCondition[] };

export type FeedPathPlanValue = Readonly<{ op: 'exact'; path: string }> | Readonly<{ op: 'prefix' | 'glob'; segments: readonly (string | '*')[] }>;

export type FeedQueryClause =
  | Readonly<{ kind: 'path'; values: readonly FeedPathPlanValue[] }>
  | Readonly<{ kind: 'depth'; min?: number; max?: number }>
  | Readonly<{ kind: 'user'; field: 'creator' | 'lastUpdateUser'; userIds: readonly string[] }>
  | Readonly<{ kind: 'time'; field: 'createdAt' | 'updatedAt'; after?: Date; before?: Date }>
  | Readonly<{ kind: 'pageType'; types: readonly FeedPageType[] }>;

/** The `text` condition of a definition: what the search driver is asked for, and where it stands in `match`. */
export type FeedKeywordPlan = Readonly<{ query: string; matchIndex: number }>;

/** What a definition selects, in terms of Pages only: no database operator and no RegExp. */
export type FeedQueryPlan = Readonly<{
  match: readonly FeedQueryClause[];
  exclude: readonly FeedQueryClause[];
  /** Answered by the search driver; `match` and `exclude` hold the Page conditions beside it. */
  keyword?: FeedKeywordPlan;
}>;

export class FeedPlanValidationError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(message);
    this.path = path;
  }
}

export type FeedQueryCompileInput = Readonly<{
  definition: StoredFeedDefinition;
  readerId: string;
  now: Date;
  /** Member user ids by stored role id. A role without an entry selects nobody. */
  roleMembers: ReadonlyMap<string, readonly string[]>;
}>;

const UNIT_MS = { h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000, w: 7 * 24 * 60 * 60 * 1000 } as const;

const withinStart = (within: string, now: Date): Date => new Date(now.getTime() - Number(within.slice(0, -1)) * UNIT_MS[within.at(-1) as keyof typeof UNIT_MS]);

const segmentsOf = (path: string): string[] => {
  const body = path.slice(1).replace(/\/$/, '');
  return body === '' ? [] : body.split('/');
};

const compileUserIds = (condition: { users?: readonly string[]; viewer?: true }, readerId: string, clausePath: string): string[] => {
  const ids = condition.users ?? [];
  ids.forEach((id, index) => {
    if (!isValidObjectId(id)) throw new FeedPlanValidationError(`${clausePath}.users.${index}`, 'is not a user reference');
  });
  return [...new Set(condition.viewer ? [...ids, readerId] : ids)];
};

const compileAuthorIds = (
  condition: Extract<StoredFeedCondition, { field: 'author' }>,
  clausePath: string,
  { readerId, roleMembers }: FeedQueryCompileInput,
): string[] => {
  if ('expectedRoleIds' in condition) {
    throw new FeedPlanValidationError(`${clausePath}.expectedRoleIds`, 'is not part of a stored definition');
  }
  const roleIds = condition.roles ?? [];
  roleIds.forEach((id, index) => {
    if (!isValidObjectId(id)) throw new FeedPlanValidationError(`${clausePath}.roles.${index}`, 'is not a role reference');
  });
  return [...new Set([...compileUserIds(condition, readerId, clausePath), ...roleIds.flatMap((id) => roleMembers.get(id) ?? [])])];
};

const compileClause = (condition: StoredFeedCondition, clausePath: string, input: FeedQueryCompileInput): FeedQueryClause => {
  const { readerId, now } = input;
  switch (condition.field) {
    case 'path': {
      const { op } = condition;
      return {
        kind: 'path',
        values: condition.values.map((value): FeedPathPlanValue => (op === 'exact' ? { op, path: value } : { op, segments: segmentsOf(value) })),
      };
    }
    case 'depth':
      return {
        kind: 'depth',
        ...(condition.min !== undefined ? { min: condition.min } : {}),
        ...(condition.max !== undefined ? { max: condition.max } : {}),
      };
    case 'author':
      return { kind: 'user', field: 'creator', userIds: compileAuthorIds(condition, clausePath, input) };
    case 'lastUpdater':
      return { kind: 'user', field: 'lastUpdateUser', userIds: compileUserIds(condition, readerId, clausePath) };
    case 'createdAt':
    case 'updatedAt': {
      const { after, before } = condition;
      return {
        kind: 'time',
        field: condition.field,
        ...(after !== undefined ? { after: typeof after === 'string' ? new Date(after) : withinStart(after.within, now) } : {}),
        ...(before !== undefined ? { before: new Date(before) } : {}),
      };
    }
    case 'type':
      return { kind: 'pageType', types: [...new Set(condition.in)] };
    case 'text':
      throw new FeedPlanValidationError(`${clausePath}.field`, 'text may appear only in match');
    default: {
      const unknown: never = condition;
      throw new FeedPlanValidationError(clausePath, `unknown condition ${JSON.stringify((unknown as { field?: unknown }).field)}`);
    }
  }
};

const compileKeyword = (definition: StoredFeedDefinition): FeedKeywordPlan | undefined => {
  const [found, second] = definition.match.flatMap((condition, matchIndex) => (condition.field === 'text' ? [{ condition, matchIndex }] : []));
  if (second) throw new FeedPlanValidationError(`match.${second.matchIndex}.field`, 'text may appear at most once');
  if (!found) return undefined;
  const parsed = FeedTextConditionSchema.safeParse(found.condition);
  if (!parsed.success) throw new FeedPlanValidationError(`match.${found.matchIndex}.query`, parsed.error.issues[0].message);
  return { query: parsed.data.query, matchIndex: found.matchIndex };
};

export function compileFeedQueryPlan(input: FeedQueryCompileInput): FeedQueryPlan {
  const { definition } = input;
  const keyword = compileKeyword(definition);
  return {
    match: definition.match.flatMap((condition, i) => (condition.field === 'text' ? [] : [compileClause(condition, `match.${i}`, input)])),
    exclude: (definition.exclude ?? []).map((condition, i) => compileClause(condition, `exclude.${i}`, input)),
    ...(keyword ? { keyword } : {}),
  };
}

/** The leading literal segments every page a path value selects lies under, one level short of the value itself. */
const hintSegmentsOf = (value: FeedPathPlanValue): readonly string[] => {
  const segments = value.op === 'exact' ? segmentsOf(value.path) : value.segments;
  const wildcard = segments.indexOf('*');
  return wildcard === -1 ? segments.slice(0, -1) : segments.slice(0, wildcard);
};

const commonPrefix = (a: readonly string[], b: readonly string[]): readonly string[] => {
  const differs = a.findIndex((segment, i) => segment !== b[i]);
  return differs === -1 ? a : a.slice(0, differs);
};

/**
 * A path prefix to narrow the keyword search with, or undefined. A search driver's prefix leaves out the page at the
 * prefix itself, so the hint stays one level above what the `path` conditions of `match` can select.
 */
export function keywordPathHint(plan: FeedQueryPlan): string | undefined {
  const heads = plan.match.flatMap((clause) => (clause.kind === 'path' ? clause.values.map(hintSegmentsOf) : []));
  if (heads.length === 0) return undefined;
  const common = heads.reduce(commonPrefix);
  return common.length === 0 ? undefined : `/${common.join('/')}`;
}

/** The oldest update time `match` can select, or undefined: every clause of `match` has to hold, so the newest bound decides. */
export function updatedAtLowerBound(plan: FeedQueryPlan): Date | undefined {
  const bounds = plan.match.flatMap((clause) => (clause.kind === 'time' && clause.field === 'updatedAt' && clause.after ? [clause.after.getTime()] : []));
  return bounds.length === 0 ? undefined : new Date(Math.max(...bounds));
}
