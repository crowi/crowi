import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CreateFeedRequestSchema,
  FEED_DEFAULT_LIMIT,
  FEED_LIMITS,
  FeedAudienceRequestSchema,
  FeedCursorSchema,
  FeedDefinitionSchema,
  FeedItemSchema,
  FeedReadAllChangeSchema,
  FeedReadRequestSchema,
  FeedReadResponseSchema,
  FeedItemsRequestSchema,
  FeedItemsResponseSchema,
  FeedListResponseSchema,
  FeedPreviewCountSchema,
  FeedPreviewRequestSchema,
  FeedPreviewResponseSchema,
  FeedRateLimitedErrorSchema,
  FeedResponseDefinitionSchema,
  FeedResponseSchema,
  FeedSchemaConditionDocSchema,
  FeedSchema,
  FeedSchemaResponseSchema,
  FeedSummarySchema,
  FeedVersionConflictErrorSchema,
  FeedVisibilitySchema,
  ListFeedsRequestSchema,
  UpdateFeedRequestSchema,
  feedValidationDetails,
  isWellFormedFeedPath,
} from './feed';

const SORT = { by: 'updatedAt', dir: 'desc' };
const PATH = { field: 'path', op: 'prefix', values: ['/docs'] };

const definition = (match: unknown[] = [PATH], extra: Record<string, unknown> = {}) => ({ schemaVersion: 1, match, sort: SORT, ...extra });

const accepts = (condition: unknown) => {
  const result = FeedDefinitionSchema.safeParse(definition([condition]));
  assert.equal(result.success, true, `${JSON.stringify(condition)} ${result.error?.message}`);
};

/** Messages of a rejected create request, as they reach the wire. */
const wireErrors = (def: unknown, extra: Record<string, unknown> = {}): string[] => {
  const result = CreateFeedRequestSchema.safeParse({ name: 'f', definition: def, ...extra });
  assert.ok(result.error, `expected a rejection: ${JSON.stringify(def).slice(0, 200)}`);
  return feedValidationDetails(result.error).fieldErrors.definition ?? [];
};

const rejectsAt = (condition: unknown, path: string) => {
  const messages = wireErrors(definition([condition]));
  assert.ok(
    messages.some((m) => m.startsWith(`${path}: `)),
    `${JSON.stringify(condition)} expected ${path}, got ${JSON.stringify(messages)}`,
  );
};

describe('schemas/feed definition structure', () => {
  it('rejects unknown keys at every level', () => {
    const cases: [unknown, string][] = [
      [definition([PATH], { extra: 1 }), 'definition'],
      [definition([{ ...PATH, minimum: 1 }]), 'definition.match.0'],
      [definition([PATH], { sort: { ...SORT, extra: 1 } }), 'definition.sort'],
      [definition([{ field: 'updatedAt', after: { within: '1d', extra: 1 } }]), 'definition.match.0.after'],
    ];
    for (const [value, path] of cases) {
      assert.ok(
        wireErrors(value).some((m) => m.startsWith(`${path}: Unrecognized key`)),
        path,
      );
    }
  });

  it('rejects empty arrays', () => {
    assert.ok(wireErrors(definition([])).some((m) => m.startsWith('definition.match: ')));
    assert.ok(wireErrors(definition([PATH], { exclude: [] })).some((m) => m.startsWith('definition.exclude: ')));
    rejectsAt({ ...PATH, values: [] }, 'definition.match.0.values');
    rejectsAt({ field: 'type', in: [] }, 'definition.match.0.in');
    rejectsAt({ field: 'author', users: [] }, 'definition.match.0.users');
    rejectsAt({ field: 'author', roles: [] }, 'definition.match.0.roles');
  });

  it('counts match and exclude together against the condition cap', () => {
    const match = Array.from({ length: 10 }, () => PATH);
    assert.equal(FeedDefinitionSchema.safeParse(definition(match, { exclude: match })).success, true);
    assert.deepEqual(wireErrors(definition(match, { exclude: [...match, PATH] })), ['definition: at most 20 conditions across match and exclude']);
  });

  it('caps the serialized size in UTF-8 bytes, as a definition-level issue', () => {
    const values = Array.from({ length: 50 }, (_, i) => `/${i}/${'あ'.repeat(100)}`);
    const big = definition([
      { ...PATH, values },
      { ...PATH, values },
    ]);
    assert.ok(JSON.stringify(big).length < FEED_LIMITS.maxDefinitionBytes);
    assert.deepEqual(wireErrors(big), ['definition: must be at most 16384 bytes when serialized']);

    const alone = FeedDefinitionSchema.safeParse(big);
    assert.ok(alone.error);
    assert.deepEqual(feedValidationDetails(alone.error), { formErrors: ['must be at most 16384 bytes when serialized'], fieldErrors: {} });
  });

  it('keys details by the top-level key and prefixes messages with the dot path, without the value', () => {
    const result = CreateFeedRequestSchema.safeParse({ name: 'f', definition: definition([{ ...PATH, values: ['secret-value'] }]) });
    assert.ok(result.error);
    const details = feedValidationDetails(result.error);
    assert.deepEqual(Object.keys(details.fieldErrors), ['definition']);
    assert.match(details.fieldErrors.definition?.[0] ?? '', /^definition\.match\.0\.values\.0: /);
    assert.ok(!JSON.stringify(details).includes('secret-value'));
  });
});

describe('schemas/feed path condition', () => {
  it('accepts the three operators and treats regex metacharacters as data', () => {
    for (const op of ['prefix', 'glob', 'exact']) accepts({ ...PATH, op, values: ['/', '/a/b/', '/a.(b)+[c]?^$|{d}\\'] });
    accepts({ ...PATH, op: 'glob', values: ['/user/*/memo', '/*'] });
  });

  it('allows "*" only as a whole segment of a glob value', () => {
    for (const value of ['/2026-*', '/**', '/a/*b']) rejectsAt({ ...PATH, op: 'glob', values: [value] }, 'definition.match.0.values.0');
    for (const op of ['prefix', 'exact']) rejectsAt({ ...PATH, op, values: ['/a/*'] }, 'definition.match.0.values.0');
  });

  it('enforces the leading slash, segment, length and control-character rules', () => {
    accepts({ ...PATH, values: [`/${'a'.repeat(511)}`, '/a'.repeat(12)] });
    for (const value of ['a', '', '//', '/a//b', '/a//', `/${'a'.repeat(512)}`, '/a'.repeat(13), '/a\u0085', '/a\tb']) {
      rejectsAt({ ...PATH, values: [value] }, 'definition.match.0.values.0');
    }
    rejectsAt({ ...PATH, values: Array.from({ length: 51 }, () => '/a') }, 'definition.match.0.values');
  });

  it('checks structure only in isWellFormedFeedPath', () => {
    assert.equal(isWellFormedFeedPath('/user/*/memo'), true);
    assert.equal(isWellFormedFeedPath('/'), true);
    assert.equal(isWellFormedFeedPath('/a/'), true);
    for (const value of ['', 'a', '//', '/a//b', '/a\u0000', '/a'.repeat(13)]) assert.equal(isWellFormedFeedPath(value), false, JSON.stringify(value));
  });
});

describe('schemas/feed other conditions', () => {
  it('validates depth', () => {
    for (const c of [{ max: 0 }, { min: 1 }, { min: 2, max: 2 }, { min: 0, max: 32 }]) accepts({ field: 'depth', ...c });
    for (const c of [{}, { min: 0 }]) rejectsAt({ field: 'depth', ...c }, 'definition.match.0');
    rejectsAt({ field: 'depth', min: 3, max: 2 }, 'definition.match.0.max');
    rejectsAt({ field: 'depth', max: 33 }, 'definition.match.0.max');
    rejectsAt({ field: 'depth', max: 1.5 }, 'definition.match.0.max');
  });

  it('validates time bounds', () => {
    for (const field of ['createdAt', 'updatedAt']) {
      accepts({ field, after: '2026-01-01T00:00:00+09:00', before: '2026-02-01T00:00:00Z' });
      accepts({ field, after: { within: '3650d' }, before: '2026-02-01T00:00:00Z' });
      for (const within of ['1h', '2w']) accepts({ field, after: { within } });
    }
    rejectsAt({ field: 'updatedAt' }, 'definition.match.0');
    rejectsAt({ field: 'updatedAt', after: '2026-02-01T00:00:00Z', before: '2026-02-01T00:00:00Z' }, 'definition.match.0.after');
    rejectsAt({ field: 'updatedAt', after: '2026-02-01' }, 'definition.match.0.after');
    for (const within of ['0d', '3651d', '1m', '1', 'd', '01d']) rejectsAt({ field: 'updatedAt', after: { within } }, 'definition.match.0.after.within');
  });

  it('needs a selector on author and lastUpdater, and viewer is literal true', () => {
    for (const field of ['author', 'lastUpdater']) {
      accepts({ field, users: ['taro', 'first.last'] });
      accepts({ field, viewer: true });
      rejectsAt({ field }, 'definition.match.0');
      rejectsAt({ field, viewer: false }, 'definition.match.0.viewer');
    }
    rejectsAt({ field: 'lastUpdater', viewer: true, roles: ['dev'] }, 'definition.match.0');
  });

  it('validates type, sort and schemaVersion', () => {
    accepts({ field: 'type', in: ['portal', 'public', 'user'] });
    rejectsAt({ field: 'type', in: ['private'] }, 'definition.match.0.in.0');
    rejectsAt({ field: 'type', in: ['user', 'user', 'user', 'user'] }, 'definition.match.0.in');
    for (const value of [
      { schemaVersion: 1, match: [PATH] },
      definition([PATH], { sort: { by: 'createdAt', dir: 'desc' } }),
      definition([PATH], { sort: { by: 'updatedAt', dir: 'asc' } }),
      definition([PATH], { schemaVersion: 2 }),
    ]) {
      assert.equal(FeedDefinitionSchema.safeParse(value).success, false, JSON.stringify(value));
    }
  });
});

describe('schemas/feed role selectors', () => {
  const id = (n: number) => String(n).padStart(24, '0');

  it('accepts author.roles in match and exclude, alone or mixed with users and viewer', () => {
    accepts({ field: 'author', roles: ['dev'] });
    accepts({ field: 'author', users: ['taro'], viewer: true, roles: ['dev', ' Spaced Name '] });
    assert.equal(FeedDefinitionSchema.safeParse(definition([PATH], { exclude: [{ field: 'author', roles: ['dev'] }] })).success, true);
  });

  it('takes any existing display name, bounded by the definition byte cap', () => {
    accepts({ field: 'author', roles: ['x'.repeat(256), 'tab\tand\u0085control'] });
    rejectsAt({ field: 'author', roles: [''] }, 'definition.match.0.roles.0');
    rejectsAt({ field: 'author', roles: Array.from({ length: 51 }, (_, i) => `r${i}`) }, 'definition.match.0.roles');
    assert.deepEqual(wireErrors(definition([{ field: 'author', roles: ['x'.repeat(FEED_LIMITS.maxDefinitionBytes)] }])), [
      'definition: must be at most 16384 bytes when serialized',
    ]);
  });

  it('takes expectedRoleIds only as one lowercase hex id for each entry of roles', () => {
    accepts({ field: 'author', roles: ['a', 'b'], expectedRoleIds: [id(1), id(2)] });
    rejectsAt({ field: 'author', roles: ['a', 'b'], expectedRoleIds: [id(1)] }, 'definition.match.0.expectedRoleIds');
    rejectsAt({ field: 'author', users: ['taro'], expectedRoleIds: [id(1)] }, 'definition.match.0.expectedRoleIds');
    rejectsAt({ field: 'author', roles: ['a'], expectedRoleIds: [] }, 'definition.match.0.expectedRoleIds');
    rejectsAt({ field: 'author', roles: ['a'], expectedRoleIds: ['ABCDEFABCDEFABCDEFABCDEF'] }, 'definition.match.0.expectedRoleIds.0');
    rejectsAt({ field: 'lastUpdater', viewer: true, expectedRoleIds: [id(1)] }, 'definition.match.0');
  });

  it('refuses a hidden marker in a request and an id or name on the hidden branch of a response', () => {
    rejectsAt({ field: 'author', roles: [{ hidden: true }] }, 'definition.match.0.roles.0');
    const response = (role: unknown) => FeedResponseDefinitionSchema.safeParse(definition([{ field: 'author', roles: [role] }])).success;
    assert.equal(response({ hidden: true }), true);
    assert.equal(response({ id: id(1), name: 'dev' }), true);
    assert.equal(response({ id: id(1), hidden: true }), false);
    assert.equal(response({ name: 'dev', hidden: true }), false);
    assert.equal(FeedResponseDefinitionSchema.safeParse(definition([{ field: 'author', roles: [{ hidden: true }], expectedRoleIds: [id(1)] }])).success, false);
  });
});

describe('schemas/feed text condition', () => {
  const TEXT = { field: 'text', query: 'hello' };

  it('accepts one text condition in match, trimmed to 1 to 200 characters', () => {
    const parsed = FeedDefinitionSchema.parse(definition([PATH, { field: 'text', query: ` ${'a'.repeat(200)} ` }]));
    assert.deepEqual(parsed.match[1], { field: 'text', query: 'a'.repeat(200) });
    const issues = (query: string) => FeedDefinitionSchema.safeParse(definition([{ field: 'text', query }])).error?.issues.map((i) => i.path.join('.'));
    for (const query of ['   ', 'a'.repeat(201), '\thello', 'hello\n', 'a\u009fb']) assert.ok(issues(query)?.includes('match.0.query'), JSON.stringify(query));
  });

  it('refuses text in exclude, a second one, unknown keys and a definition over the byte cap, naming the clause', () => {
    assert.deepEqual(wireErrors(definition([PATH], { exclude: [TEXT] })), ['definition.exclude.0.field: text may appear only in match']);
    assert.deepEqual(wireErrors(definition([TEXT, TEXT])), ['definition.match.1.field: text may appear at most once']);
    assert.match(wireErrors(definition([{ ...TEXT, mode: 'all' }]))[0], /^definition\.match\.0/);
    const wide = { field: 'path', op: 'prefix', values: Array.from({ length: 50 }, (_, i) => `/${'p'.repeat(400)}${i}`) };
    assert.match(wireErrors(definition([TEXT, wide]))[0], /^definition: must be at most/);
  });
});

describe('schemas/feed control characters in name and description', () => {
  it('rejects them and applies the length rules', () => {
    const base = { definition: definition() };
    assert.equal(CreateFeedRequestSchema.safeParse({ ...base, name: 'a'.repeat(100), description: 'd'.repeat(500) }).success, true);
    for (const [key, value] of [
      ['name', 'a\n'],
      ['name', '\u0080'],
      ['name', '   '],
      ['name', ''],
      ['name', 'a'.repeat(101)],
      ['description', 'a\u007f'],
      ['description', ''],
      ['description', 'd'.repeat(501)],
    ]) {
      const result = CreateFeedRequestSchema.safeParse({ ...base, name: 'ok', [key]: value });
      assert.ok(result.error, JSON.stringify([key, value]));
      assert.deepEqual(Object.keys(feedValidationDetails(result.error).fieldErrors), [key]);
    }
    assert.equal(CreateFeedRequestSchema.parse({ ...base, name: ' a ' }).name, ' a ');
  });
});

describe('schemas/feed cursor', () => {
  it('accepts base64url up to 128 characters only', () => {
    const wire = Buffer.from('f1|1700000000000|0123456789abcdef01234567').toString('base64url');
    for (const value of [wire, 'a', 'a'.repeat(128), 'A-_9']) assert.equal(FeedCursorSchema.safeParse(value).success, true, value);
    for (const value of ['', 'a'.repeat(129), 'a=', 'a+b', 'a/b', 'a b', 'f1|u|x']) assert.equal(FeedCursorSchema.safeParse(value).success, false, value);
    for (const key of ['cursor', 'since']) {
      const result = FeedItemsRequestSchema.safeParse({ [key]: '!' });
      assert.ok(result.error);
      assert.deepEqual(Object.keys(feedValidationDetails(result.error).fieldErrors), [key]);
    }
  });

  it('describes since as a watermark with the poll procedure', () => {
    for (const description of [FeedCursorSchema.description, FeedItemsRequestSchema.shape.since.description]) {
      for (const phrase of [/watermark/, /not a complete change log/, /no backfill/, /updatedAt is invisible/, /no removal events/, /newestCursor/]) {
        assert.match(description ?? '', phrase);
      }
    }
    assert.match(FeedSchemaResponseSchema.shape.description.description ?? '', /follow nextCursor with the same since/);
  });
});

describe('schemas/feed requests and responses', () => {
  const user = { id: 'u1', username: 'taro', name: 'Taro' };
  const summary = { id: 'f1', owner: user, name: 'n', description: null, visibility: 'private', createdAt: 'c', updatedAt: 'u' };

  it('applies defaults and keeps requests closed', () => {
    assert.equal(CreateFeedRequestSchema.parse({ name: 'f', definition: definition() }).visibility, 'private');
    assert.equal(CreateFeedRequestSchema.safeParse({ name: 'f', definition: definition(), owner: 'x' }).success, false);
    assert.deepEqual(UpdateFeedRequestSchema.parse({}), {});
    assert.deepEqual(UpdateFeedRequestSchema.parse({ description: null }), { description: null });
    assert.equal(UpdateFeedRequestSchema.safeParse({ owner: 'x' }).success, false);
    assert.deepEqual(ListFeedsRequestSchema.parse({}), { scope: 'all', limit: FEED_DEFAULT_LIMIT });
    assert.deepEqual(FeedItemsRequestSchema.parse({ limit: '100' }), { limit: 100, unread: false });
    assert.equal(FeedItemsRequestSchema.safeParse({ limit: '101' }).success, false);
    assert.equal(FeedPreviewRequestSchema.parse({ definition: definition() }).limit, FEED_DEFAULT_LIMIT);
    assert.equal(FeedPreviewRequestSchema.safeParse({ definition: definition(), limit: '5' }).success, false);
  });

  it('resolves users and roles in a returned definition, including tombstones and hidden roles', () => {
    const deleted = { id: 'u2', username: '', name: '', deleted: true };
    const parsed = FeedResponseDefinitionSchema.parse(
      definition([
        {
          field: 'author',
          users: [deleted],
          roles: [{ id: 'r1', name: 'dev' }, { hidden: true }],
        },
        { field: 'lastUpdater', users: [user] },
        { field: 'text', query: 'q' },
      ]),
    );
    assert.deepEqual(parsed.match[0], {
      field: 'author',
      users: [deleted],
      roles: [{ id: 'r1', name: 'dev' }, { hidden: true }],
    });
    assert.equal(FeedResponseDefinitionSchema.safeParse(definition([{ field: 'author', users: ['taro'] }])).success, false);
  });

  it('shapes single, list and item responses; summaries carry no definition', () => {
    const feed = { ...summary, version: 0, definition: definition(), degraded: { clauses: ['match.2.roles'] } };
    assert.equal(FeedResponseSchema.safeParse({ feed, notice: 'n' }).success, true);
    const list = FeedListResponseSchema.parse({ feeds: [feed], nextCursor: 'abc' });
    assert.equal('definition' in list.feeds[0], false);
    assert.equal(FeedItemsResponseSchema.shape.items.element, FeedItemSchema);
    assert.equal(FeedItemsResponseSchema.safeParse({ items: [], nextCursor: 'a', newestCursor: 'b', degraded: { clauses: [] } }).success, true);
  });

  it('describes the schema endpoint with the enforced limits', () => {
    assert.deepEqual(Object.keys(FeedSchemaResponseSchema.shape.limits.shape).sort(), Object.keys(FEED_LIMITS).sort());
    const fields = ['path', 'depth', 'author', 'author.roles', 'lastUpdater', 'createdAt', 'updatedAt', 'type', 'text'];
    const response = {
      schemaVersion: 1,
      description: 'd',
      sort: SORT,
      limits: { ...FEED_LIMITS },
      withinUnits: ['h', 'd', 'w'],
      visibility: { values: ['private', 'restricted', 'workspace'], default: 'private', disclosure: 'x' },
      conditions: fields.map((field) => ({ field, available: true })),
      roles: [],
      createdAtMeaning: 'm',
    };
    assert.deepEqual(FeedSchemaResponseSchema.parse(response).limits, { ...FEED_LIMITS });
    assert.equal(FeedSchemaConditionDocSchema.safeParse({ field: 'text', available: false }).success, false);
    assert.equal(FeedSchemaConditionDocSchema.safeParse({ field: 'text', available: false, unavailableReason: 'later' }).success, true);
    assert.equal(
      FeedSchemaConditionDocSchema.safeParse({ field: 'text', available: false, unavailableReason: 'x', unavailableCode: 'rebuild-required' }).success,
      true,
    );
    assert.equal(FeedSchemaConditionDocSchema.safeParse({ field: 'text', available: true, indexLagMs: 10000 }).success, true);
    assert.equal(FeedSchemaConditionDocSchema.safeParse({ field: 'text', available: true, indexLagMs: -1 }).success, false);
  });

  it('shapes the rate-limit error', () => {
    const error = { code: 'RATE_LIMITED', message: 'slow down', details: { retryAfterSeconds: 3 } };
    assert.equal(FeedRateLimitedErrorSchema.safeParse({ error }).success, true);
    assert.equal(FeedRateLimitedErrorSchema.safeParse({ error: { ...error, details: { retryAfterSeconds: 0 } } }).success, false);
  });
});

describe('schemas/feed audience', () => {
  const create = (extra: Record<string, unknown>) => CreateFeedRequestSchema.safeParse({ name: 'f', definition: definition(), ...extra });
  const names = (count: number) => Array.from({ length: count }, (_, i) => `u${i}`);
  const audienceErrors = (audience: unknown) => {
    const result = create({ visibility: 'restricted', audience });
    assert.ok(result.error);
    return feedValidationDetails(result.error).fieldErrors.audience;
  };

  it('has three visibilities and defaults to private', () => {
    assert.deepEqual(FeedVisibilitySchema.options, ['private', 'restricted', 'workspace']);
    assert.equal(create({}).data?.visibility, 'private');
  });

  it('accepts an audience of users and roles on create and update', () => {
    const audience = { users: ['bob'], roles: ['Design'], expectedRoleIds: ['0123456789abcdef01234567'] };
    assert.deepEqual(create({ visibility: 'restricted', audience }).data?.audience, audience);
    assert.deepEqual(UpdateFeedRequestSchema.parse({ audience }).audience, audience);
  });

  it('caps users and roles together', () => {
    const half = FEED_LIMITS.maxAudience / 2;
    assert.equal(FeedAudienceRequestSchema.safeParse({ users: names(half), roles: names(half) }).success, true);
    assert.deepEqual(audienceErrors({ users: names(half), roles: names(half + 1) }), ['audience: at most 50 users and roles together']);
  });

  it('needs one expected role id for each role', () => {
    assert.deepEqual(audienceErrors({ users: [], roles: ['A', 'B'], expectedRoleIds: ['0123456789abcdef01234567'] }), [
      'audience.expectedRoleIds: needs one id for each entry of roles',
    ]);
  });

  it('keeps the audience out of the summary', () => {
    assert.equal('audience' in FeedSummarySchema.shape, false);
  });
});

describe('feed read state shapes', () => {
  it('takes one to one hundred page ids', () => {
    const ids = (n: number) => ({ page_ids: Array.from({ length: n }, () => 'a') });
    assert.equal(FeedReadRequestSchema.safeParse(ids(0)).success, false);
    assert.equal(FeedReadRequestSchema.safeParse(ids(1)).success, true);
    assert.equal(FeedReadRequestSchema.safeParse(ids(100)).success, true);
    assert.equal(FeedReadRequestSchema.safeParse(ids(101)).success, false);
  });

  it('takes an optional revision per requested page only', () => {
    const request = (revision_ids: unknown) => FeedReadRequestSchema.safeParse({ page_ids: ['a', 'b'], revision_ids }).success;
    assert.equal(request(undefined), true);
    assert.equal(request({ a: 'r1' }), true);
    assert.equal(request({ c: 'r1' }), false);
    const result = (updated: boolean | undefined) => FeedReadResponseSchema.safeParse({ results: [{ pageId: 'a', marked: false, updated }] }).success;
    assert.deepEqual([result(undefined), result(true)], [true, true]);
  });

  it('requires both earlier values of a change, or neither', () => {
    const id = 'a'.repeat(24);
    const at = '2026-01-01T00:00:00.000Z';
    const change = (previousRevisionId: string | null, previousReadAt: string | null) =>
      FeedReadAllChangeSchema.safeParse({ pageId: id, previousRevisionId, previousReadAt }).success;
    assert.equal(change(null, null), true);
    assert.equal(change(id, at), true);
    assert.equal(change(id, null), false);
    assert.equal(change(null, at), false);
  });

  it('keeps the read state of an item optional', () => {
    assert.equal(FeedItemSchema.shape.read.safeParse(undefined).success, true);
    assert.equal(FeedItemSchema.shape.read.safeParse({ unread: true, lastReadRevisionId: null, readAt: null }).success, true);
  });

  it('reads unread as true only for true and 1', () => {
    const unread = (value: unknown) => FeedItemsRequestSchema.parse({ unread: value }).unread;
    assert.deepEqual([unread('true'), unread('1'), unread(true), unread('false'), unread('0'), unread(undefined)], [true, true, true, false, false, false]);
  });
});

describe('feed version and preview count', () => {
  const feed = {
    id: 'a'.repeat(24),
    owner: { id: 'b'.repeat(24), username: 'alice', name: 'Alice' },
    name: 'Feed',
    description: null,
    visibility: 'private',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 0,
    definition: { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/dev'] }], sort: { by: 'updatedAt', dir: 'desc' } },
  };

  it('takes a version that is a non-negative integer, on a feed and on an update', () => {
    for (const version of [0, 7]) {
      assert.equal(UpdateFeedRequestSchema.safeParse({ version }).success, true);
      assert.equal(FeedSchema.safeParse({ ...feed, version }).success, true);
    }
    for (const version of [-1, 1.5, '1', null]) assert.equal(UpdateFeedRequestSchema.safeParse({ version }).success, false);
    assert.equal(UpdateFeedRequestSchema.safeParse({}).success, true);
    assert.equal(UpdateFeedRequestSchema.safeParse({ revision: 1 }).success, false);
    assert.equal(FeedSchema.safeParse({ ...feed, version: undefined }).success, false);
  });

  it('counts at most maxCount pages, on the preview response only', () => {
    assert.equal(FEED_LIMITS.maxCount, 100);
    assert.equal(FeedPreviewCountSchema.safeParse({ value: 0, capped: false }).success, true);
    assert.equal(FeedPreviewCountSchema.safeParse({ value: FEED_LIMITS.maxCount, capped: true }).success, true);
    for (const count of [{ value: 101, capped: true }, { value: -1, capped: false }, { value: 1 }, { value: 1, capped: false, total: 1 }]) {
      assert.equal(FeedPreviewCountSchema.safeParse(count).success, false);
    }
    assert.equal(FeedPreviewResponseSchema.safeParse({ items: [] }).success, true);
    assert.equal(FeedPreviewResponseSchema.safeParse({ items: [], count: { value: 1, capped: false } }).success, true);
    assert.ok(!('count' in FeedItemsResponseSchema.shape));
  });

  it('describes a conflict as the current feed and nothing else', () => {
    const conflict = { error: { code: 'FEED_VERSION_CONFLICT', message: 'm', details: { feed } } };
    assert.equal(FeedVersionConflictErrorSchema.safeParse(conflict).success, true);
    assert.equal(FeedVersionConflictErrorSchema.safeParse({ error: { ...conflict.error, code: 'CONFLICT' } }).success, false);
    assert.equal(FeedVersionConflictErrorSchema.safeParse({ error: { ...conflict.error, details: {} } }).success, false);
    assert.equal(FeedVersionConflictErrorSchema.safeParse({ error: { ...conflict.error, extra: 1 } }).success, false);
  });
});
