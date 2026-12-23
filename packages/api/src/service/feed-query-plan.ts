import type { FeedCondition, FeedDefinition } from '@crowi/api-contract';

import { isValidObjectId } from 'src/util/object-id';
import type { FeedPageType } from 'src/util/page-type';

/** A definition as stored: every user and role reference is an id. */
export type StoredFeedDefinition = FeedDefinition;

export type FeedPathPlanValue = Readonly<{ op: 'exact'; path: string }> | Readonly<{ op: 'prefix' | 'glob'; segments: readonly (string | '*')[] }>;

export type FeedQueryClause =
  | Readonly<{ kind: 'path'; values: readonly FeedPathPlanValue[] }>
  | Readonly<{ kind: 'depth'; min?: number; max?: number }>
  | Readonly<{ kind: 'user'; field: 'creator' | 'lastUpdateUser'; userIds: readonly string[] }>
  | Readonly<{ kind: 'time'; field: 'createdAt' | 'updatedAt'; after?: Date; before?: Date }>
  | Readonly<{ kind: 'pageType'; types: readonly FeedPageType[] }>;

/** What a definition selects, in terms of Pages only: no database operator and no RegExp. */
export type FeedQueryPlan = Readonly<{
  match: readonly FeedQueryClause[];
  exclude: readonly FeedQueryClause[];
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

const compileClause = (condition: FeedCondition, clausePath: string, { readerId, now }: FeedQueryCompileInput): FeedQueryClause => {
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
      if (condition.roles !== undefined) {
        throw new FeedPlanValidationError(`${clausePath}.roles`, 'roles is not available until role-based access conditions are enabled');
      }
      return { kind: 'user', field: 'creator', userIds: compileUserIds(condition, readerId, clausePath) };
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
      throw new FeedPlanValidationError(`${clausePath}.field`, 'text is not available until keyword feeds are enabled');
    default: {
      const unknown: never = condition;
      throw new FeedPlanValidationError(clausePath, `unknown condition ${JSON.stringify((unknown as { field?: unknown }).field)}`);
    }
  }
};

export function compileFeedQueryPlan(input: FeedQueryCompileInput): FeedQueryPlan {
  const { definition } = input;
  return {
    match: definition.match.map((condition, i) => compileClause(condition, `match.${i}`, input)),
    exclude: (definition.exclude ?? []).map((condition, i) => compileClause(condition, `exclude.${i}`, input)),
  };
}
