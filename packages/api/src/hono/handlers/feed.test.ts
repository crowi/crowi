import {
  FEED_LIMITS,
  FeedListResponseSchema,
  FeedResponseSchema,
  FeedSchemaResponseSchema,
  FeedServiceUnavailableErrorSchema,
  FeedValidationErrorSchema,
  FeedVersionConflictErrorSchema,
  InsufficientScopeErrorSchema,
} from '@crowi/api-contract';
import { FEED_VISIBILITY_DISCLOSURE, FEED_WORKSPACE_NOTICE } from 'src/service/feed';
import { withSearchDriver } from 'src/test/feed-services';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Feed not found' } };
const FORBIDDEN = { error: { code: 'FORBIDDEN', message: 'Only the feed owner can modify this feed' } };

const definition = { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/feed-routes'] }], sort: { by: 'updatedAt', dir: 'desc' } };

describe('Routes /api/feeds (Hono)', () => {
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let other: Awaited<ReturnType<typeof createTestUser>>;

  beforeAll(async () => {
    owner = await createTestUser({ name: 'Feed Owner', username: 'feedRoutesOwner', email: 'feed-routes-owner@example.com' });
    other = await createTestUser({ name: 'Feed Other', username: 'feedRoutesOther', email: 'feed-routes-other@example.com' });
  });

  beforeEach(async () => {
    await crowi.model('Feed').deleteMany({});
  });

  const api = (method: 'get' | 'post' | 'patch' | 'delete', path: string, token: string) => request(app)[method](`/api${path}`).set(authHeaders(token));

  const create = async (token: string, extra: Record<string, unknown> = {}) => {
    const res = await api('post', '/feeds', token).send({ name: 'Routes', definition, ...extra });
    expect(res.status).toBe(201);
    return res;
  };

  describe('authentication and scopes', () => {
    const scoped = (scopes: string[]) => createJwtUtil(crowi).signOauthAccessToken({ user: owner.user, scopes: scopes as never, clientId: 'crowi-cli' });

    it('answers 401 without a token on every route', async () => {
      const id = '507f1f77bcf86cd799439011';
      const responses = await Promise.all([
        request(app).get('/api/feeds'),
        request(app).post('/api/feeds').send({}),
        request(app).get('/api/feeds/schema'),
        request(app).post('/api/feeds/preview').send({}),
        request(app).get(`/api/feeds/${id}`),
        request(app).patch(`/api/feeds/${id}`).send({}),
        request(app).delete(`/api/feeds/${id}`),
        request(app).get(`/api/feeds/${id}/items`),
        request(app).get('/api/feeds/unread-counts'),
        request(app).post(`/api/feeds/${id}/read`).send({}),
        request(app).post(`/api/feeds/${id}/read-all`).send({}),
        request(app).post(`/api/feeds/${id}/read-all/undo`).send({}),
      ]);
      expect(responses.map((res) => res.status)).toEqual(Array(12).fill(401));
    });

    it('requires feed scopes, and pages:read as well to evaluate', async () => {
      const feed = await create(owner.accessToken);
      const id = feed.body.feed.id;
      const insufficient = async (token: string, method: 'get' | 'post' | 'patch' | 'delete', path: string, requiredScope: string) => {
        const res = await api(method, path, token).send(method === 'get' || method === 'delete' ? undefined : {});
        expect(res.status).toBe(403);
        expect(InsufficientScopeErrorSchema.safeParse(res.body).success).toBe(true);
        expect(res.body.error.details).toEqual({ requiredScope });
        expect(res.headers['www-authenticate']).toBe(`Bearer error="insufficient_scope", scope="${requiredScope}"`);
      };

      const pagesOnly = scoped(['pages:read']);
      await insufficient(pagesOnly, 'get', '/feeds', 'feeds:read');
      await insufficient(pagesOnly, 'get', '/feeds/schema', 'feeds:read');
      await insufficient(pagesOnly, 'get', `/feeds/${id}`, 'feeds:read');
      await insufficient(pagesOnly, 'get', `/feeds/${id}/items`, 'feeds:read');

      const readOnly = scoped(['feeds:read']);
      expect((await api('get', '/feeds', readOnly)).status).toBe(200);
      await insufficient(readOnly, 'post', '/feeds', 'feeds:write');
      await insufficient(readOnly, 'patch', `/feeds/${id}`, 'feeds:write');
      await insufficient(readOnly, 'delete', `/feeds/${id}`, 'feeds:write');
      await insufficient(readOnly, 'post', '/feeds/preview', 'pages:read');
      await insufficient(readOnly, 'get', `/feeds/${id}/items`, 'pages:read');

      expect((await api('get', '/feeds', scoped(['feeds:write']))).status).toBe(200);
      const evaluator = scoped(['feeds:read', 'pages:read']);
      expect((await api('get', `/feeds/${id}/items`, evaluator)).status).toBe(200);
      expect((await api('post', '/feeds/preview', evaluator).send({ definition })).status).toBe(200);
    });
  });

  it('creates with 201, reads and updates with 200, deletes with { ok: true }', async () => {
    const created = await create(owner.accessToken, { description: 'first' });
    expect(FeedResponseSchema.safeParse(created.body).success).toBe(true);
    const id = created.body.feed.id;

    expect((await api('get', `/feeds/${id}`, owner.accessToken)).status).toBe(200);
    const patched = await api('patch', `/feeds/${id}`, owner.accessToken).send({ name: 'Renamed', description: null });
    expect([patched.status, patched.body.feed.name, patched.body.feed.description]).toEqual([200, 'Renamed', null]);
    const removed = await api('delete', `/feeds/${id}`, owner.accessToken);
    expect([removed.status, removed.body]).toEqual([200, { ok: true }]);
  });

  describe('a restricted feed', () => {
    let third: Awaited<ReturnType<typeof createTestUser>>;
    beforeAll(async () => {
      third = await createTestUser({ name: 'Feed Third Name', username: 'feedRoutesThird', email: 'feed-routes-third@example.com' });
    });
    const audienceOf = (...users: string[]) => ({ users, roles: [] });
    const storedUserIds = async (id: string) => (await crowi.model('Feed').findById(id).lean())?.sharedWith?.userIds.map(String);

    it('stores the named users without duplicates or the owner, on create and on update', async () => {
      const res = await create(owner.accessToken, {
        visibility: 'restricted',
        audience: audienceOf('feedRoutesOther', 'feedRoutesOwner', 'feedRoutesOther'),
      });
      const { id, audience } = res.body.feed;
      expect(audience).toEqual({ users: [{ id: String(other.user._id), username: 'feedRoutesOther', name: 'Feed Other' }], roles: [] });
      expect(await storedUserIds(id)).toEqual([String(other.user._id)]);

      const updated = await api('patch', `/feeds/${id}`, owner.accessToken).send({
        visibility: 'restricted',
        audience: audienceOf('feedRoutesThird', 'feedRoutesOwner'),
      });
      expect(updated.status).toBe(200);
      expect(await storedUserIds(id)).toEqual([String(third.user._id)]);

      for (const send of [
        () => api('post', '/feeds', owner.accessToken).send({ name: 'x', definition, visibility: 'restricted', audience: audienceOf('feedRoutesOwner') }),
        () => api('patch', `/feeds/${id}`, owner.accessToken).send({ audience: audienceOf('feedRoutesOwner') }),
      ]) {
        const refused = await send();
        expect([refused.status, refused.body.error.details.fieldErrors]).toEqual([400, { audience: ['audience: needs at least one user or role'] }]);
      }
    });

    it('tells nobody but the owner who it is shared with', async () => {
      const audience = audienceOf('feedRoutesOther', 'feedRoutesThird');
      const { id } = (await create(owner.accessToken, { visibility: 'restricted', audience })).body.feed;

      const detail = await api('get', `/feeds/${id}`, other.accessToken);
      const list = await api('get', '/feeds', other.accessToken);
      const ownList = await api('get', '/feeds', owner.accessToken);
      const refused = await api('patch', `/feeds/${id}`, other.accessToken).send({ name: 'x', version: 9 });
      expect([detail.status, list.body.feeds.length, refused.status]).toEqual([200, 1, 403]);
      for (const res of [detail, list, refused, ownList]) {
        expect(res.text).not.toContain('"audience"');
        for (const value of [String(third.user._id), 'feedRoutesThird', 'Feed Third Name']) expect(res.text).not.toContain(value);
      }

      const conflicted = await api('patch', `/feeds/${id}`, owner.accessToken).send({ name: 'stale', version: 9 });
      expect([conflicted.status, conflicted.body.error.details.feed.audience.users.length]).toEqual([409, 2]);
    });
  });

  it('adds the disclosure notice exactly when a write leaves the feed shared with the workspace', async () => {
    const privateFeed = await create(owner.accessToken);
    expect(privateFeed.body.notice).toBeUndefined();
    const shared = await create(owner.accessToken, { visibility: 'workspace' });
    expect(shared.body.notice).toBe(FEED_WORKSPACE_NOTICE);

    const id = privateFeed.body.feed.id;
    const patch = async (body: Record<string, unknown>) => (await api('patch', `/feeds/${id}`, owner.accessToken).send(body)).body.notice;
    expect(await patch({ visibility: 'workspace' })).toBe(FEED_WORKSPACE_NOTICE);
    expect(await patch({ name: 'Still shared' })).toBe(FEED_WORKSPACE_NOTICE);
    expect(await patch({})).toBe(FEED_WORKSPACE_NOTICE);
    expect((await api('get', `/feeds/${id}`, owner.accessToken)).body.notice).toBeUndefined();
    expect(await patch({ visibility: 'private' })).toBeUndefined();
  });

  it('refuses an update from an older version with 409 and the current feed, and takes one without a version', async () => {
    const id = (await create(owner.accessToken)).body.feed.id;
    const patch = (body: Record<string, unknown>, token = owner.accessToken) => api('patch', `/feeds/${id}`, token).send(body);

    const first = await patch({ name: 'First', version: 0 });
    expect([first.status, first.body.feed.version]).toEqual([200, 1]);

    const stale = await patch({ name: 'Stale', version: 0 });
    expect(stale.status).toBe(409);
    expect(FeedVersionConflictErrorSchema.safeParse(stale.body).success).toBe(true);
    expect(stale.body.error).toMatchObject({ code: 'FEED_VERSION_CONFLICT', details: { feed: { id, name: 'First', version: 1 } } });
    expect((await api('get', `/feeds/${id}`, owner.accessToken)).body.feed).toMatchObject({ name: 'First', version: 1 });

    const retried = await patch({ name: 'Second', version: stale.body.error.details.feed.version });
    expect([retried.status, retried.body.feed.version]).toEqual([200, 2]);
    const unchecked = await patch({ name: 'Third' });
    expect([unchecked.status, unchecked.body.feed.version]).toEqual([200, 3]);

    // An empty patch writes nothing, so the version is not looked at.
    const empty = await patch({ version: 0 });
    expect([empty.status, empty.body.feed.version]).toEqual([200, 3]);
    for (const version of [-1, 1.5, '3']) expect((await patch({ name: 'x', version })).status).toBe(400);
    expect((await patch({ definition: { ...definition, match: [{ field: 'author', users: ['feedRoutesNobody'] }] }, version: 0 })).status).toBe(400);
    expect((await patch({ name: 'x', version: 0 }, other.accessToken)).status).toBe(404);
    expect((await patch({ visibility: 'workspace' })).status).toBe(200);
    expect((await patch({ name: 'x', version: 0 }, other.accessToken)).status).toBe(403);
  });

  it('refuses a non-owner of a workspace feed with 403, and hides it once it is private again', async () => {
    const id = (await create(owner.accessToken, { visibility: 'workspace' })).body.feed.id;

    for (const res of [await api('patch', `/feeds/${id}`, other.accessToken).send({ name: 'x' }), await api('delete', `/feeds/${id}`, other.accessToken)]) {
      expect([res.status, res.body]).toEqual([403, FORBIDDEN]);
    }

    await api('patch', `/feeds/${id}`, owner.accessToken).send({ visibility: 'private' });
    expect((await api('get', `/feeds/${id}`, other.accessToken)).status).toBe(404);
  });

  it('answers the same 404 body for unknown, malformed, deleted and private feeds on every route', async () => {
    const hidden = (await create(owner.accessToken)).body.feed.id;
    const gone = (await create(owner.accessToken)).body.feed.id;
    await api('delete', `/feeds/${gone}`, owner.accessToken);

    const bodies: string[] = [];
    for (const id of ['507f1f77bcf86cd799439011', 'not-an-id', gone, hidden]) {
      for (const res of [
        await api('get', `/feeds/${id}`, other.accessToken),
        await api('patch', `/feeds/${id}`, other.accessToken).send({ name: 'x' }),
        await api('delete', `/feeds/${id}`, other.accessToken),
        await api('get', `/feeds/${id}/items`, other.accessToken),
      ]) {
        expect(res.status).toBe(404);
        bodies.push(res.text);
      }
    }
    expect(new Set(bodies)).toEqual(new Set([JSON.stringify(NOT_FOUND)]));
  });

  it('rejects a schema-violating PATCH body with 400 before looking the feed up', async () => {
    const res = await api('patch', '/feeds/not-an-id', owner.accessToken).send({ name: 1 });
    expect(res.status).toBe(400);
  });

  it('lists summaries by scope, limit and cursor', async () => {
    await create(owner.accessToken, { name: 'mine-private' });
    await create(owner.accessToken, { name: 'mine-shared', visibility: 'workspace' });
    await create(other.accessToken, { name: 'their-shared', visibility: 'workspace' });
    await create(other.accessToken, { name: 'their-private' });

    const names = async (query: string) => {
      const res = await api('get', `/feeds${query}`, owner.accessToken);
      expect(res.status).toBe(200);
      expect(FeedListResponseSchema.safeParse(res.body).success).toBe(true);
      for (const feed of res.body.feeds) expect(feed.definition).toBeUndefined();
      return { names: res.body.feeds.map((feed: { name: string }) => feed.name).sort(), next: res.body.nextCursor as string | undefined };
    };

    expect((await names('')).names).toEqual(['mine-private', 'mine-shared', 'their-shared']);
    expect((await names('?scope=mine')).names).toEqual(['mine-private', 'mine-shared']);
    expect((await names('?scope=shared')).names).toEqual(['mine-shared', 'their-shared']);

    const first = await names('?limit=2');
    expect(first.next).toBeDefined();
    const second = await names(`?limit=2&cursor=${first.next}`);
    expect([...first.names, ...second.names].sort()).toEqual(['mine-private', 'mine-shared', 'their-shared']);
    expect(second.next).toBeUndefined();

    for (const [query, field] of [
      ['?limit=101', 'limit'],
      ['?cursor=abc', 'cursor'],
    ]) {
      const res = await api('get', `/feeds${query}`, owner.accessToken);
      expect(res.status).toBe(400);
      expect(res.body.error.details.fieldErrors[field][0]).toMatch(new RegExp(`^${field}:`));
    }
  });

  it('answers the Slack setting of each feed, reading the rows of a listed page at once', async () => {
    const on = (await create(owner.accessToken, { name: 'on' })).body.feed;
    const off = (await create(owner.accessToken, { name: 'off' })).body.feed;
    const none = (await create(owner.accessToken, { name: 'none' })).body.feed;
    const model = crowi.model('FeedNotification');
    await model.create({ feed: on.id, enabled: true, channel: { id: 'C0123456', name: 'daily' }, timing: 'weekly', timeOfDay: '18:30' });
    await model.create({ feed: off.id, enabled: false, channel: { id: 'C0123456', name: 'daily' } });
    const slack = { channelName: 'daily', timing: 'weekly', timeOfDay: '18:30' };
    expect(none.slack).toBeNull();

    const find = jest.spyOn(model, 'find');
    const findOne = jest.spyOn(model, 'findOne');
    const listed = await api('get', '/feeds', owner.accessToken);
    expect(find).toHaveBeenCalledTimes(1);
    expect(findOne).not.toHaveBeenCalled();
    find.mockRestore();
    findOne.mockRestore();
    expect(Object.fromEntries(listed.body.feeds.map((feed: { name: string; slack: unknown }) => [feed.name, feed.slack]))).toEqual({
      on: slack,
      off: null,
      none: null,
    });

    expect((await api('get', `/feeds/${on.id}`, owner.accessToken)).body.feed.slack).toEqual(slack);
    const updated = await api('patch', `/feeds/${on.id}`, owner.accessToken).send({ description: 'changed', version: on.version });
    expect([updated.status, updated.body.feed.slack]).toEqual([200, slack]);
    const conflicted = await api('patch', `/feeds/${on.id}`, owner.accessToken).send({ description: 'stale', version: on.version });
    expect([conflicted.status, conflicted.body.error.details.feed.slack]).toEqual([409, slack]);

    // The name of a private channel reaches the owner only.
    await model.updateOne({ feed: on.id }, { $set: { 'channel.isPrivate': true } });
    await api('patch', `/feeds/${on.id}`, owner.accessToken).send({ visibility: 'workspace' });
    const hidden = { channelName: null, channelPrivate: true, timing: 'weekly', timeOfDay: '18:30' };
    const own = { ...slack, channelPrivate: true };
    for (const [token, expected] of [
      [owner.accessToken, own],
      [other.accessToken, hidden],
    ] as const) {
      expect((await api('get', `/feeds/${on.id}`, token)).body.feed.slack).toEqual(expected);
      const rows = (await api('get', '/feeds', token)).body.feeds as { id: string; slack: unknown }[];
      expect(rows.find((feed) => feed.id === on.id)?.slack).toEqual(expected);
    }
  });

  it('describes the grammar from constants', async () => {
    const res = await api('get', '/feeds/schema', owner.accessToken);
    expect(res.status).toBe(200);
    expect(FeedSchemaResponseSchema.safeParse(res.body).success).toBe(true);
    expect(res.body.limits).toEqual({ ...FEED_LIMITS });
    expect(res.body.limits.maxCount).toBe(100);
    expect(FeedSchemaResponseSchema.shape.limits.shape.maxCount.description).toContain('preview counts');
    expect(res.body.withinUnits).toEqual(['h', 'd', 'w']);
    expect(res.body.roles).toEqual([]);
    expect(res.body.visibility).toEqual({ values: ['private', 'restricted', 'workspace'], default: 'private', disclosure: FEED_VISIBILITY_DISCLOSURE });
    for (const phrase of ['Role names are visible only to readers who can select those roles', 'infer role membership', 'only pages they can read']) {
      expect(FEED_WORKSPACE_NOTICE).toContain(phrase);
    }
    expect(res.body.conditions.map((c: { field: string; available: boolean }) => [c.field, c.available])).toEqual([
      ['path', true],
      ['depth', true],
      ['author', true],
      ['author.roles', false],
      ['lastUpdater', true],
      ['createdAt', true],
      ['updatedAt', true],
      ['type', true],
      ['text', true],
    ]);
    expect(res.body.conditions[3].unavailableReason).toBe('Role conditions require page access policies.');
    expect(res.headers['cache-control']).toBe('private, no-store');
    // The test server runs the mongo driver, which reads saved data directly.
    expect(res.body.conditions[8]).toEqual({ field: 'text', available: true, indexLagMs: 0 });
    expect(res.body.description).toContain('no relevance ranking');
    expect(res.body.description).toContain('after and before are inclusive of their boundary');
    expect(res.body.description).toContain('then store newestCursor as the next since.');
    expect(res.body.createdAtMeaning).toContain('a web editor draft is created when the editor opens');
  });

  describe('keyword availability', () => {
    const textDefinition = { ...definition, match: [...definition.match, { field: 'text', query: 'needle' }] };
    const oldIndex = {
      supportsAuthorizationFilter: true,
      capabilities: async () => ({ timeSort: false, timeSortUnavailableReason: 'rebuild-required' as const }),
    };
    const down = {
      supportsAuthorizationFilter: true,
      capabilities: async () => {
        throw new Error('https://user:secret@engine.invalid is down');
      },
    };

    it.each([
      ['rebuild-required', oldIndex, 'Keyword feeds require a rebuilt search index. Ask an administrator to run crowi-admin rebuild search.'],
      ['not-configured', null, 'Configure the active search driver to enable keyword feeds.'],
      ['unsupported', { supportsAuthorizationFilter: true }, 'The active search driver does not support keyword feeds.'],
      ['unreachable', down, 'The search engine is unavailable. Try again or contact an administrator.'],
    ])('describes %s in the schema and refuses a text definition with its code, keeping details writable', async (code, driver, reason) => {
      const id = (await create(owner.accessToken, { definition: textDefinition, visibility: 'workspace' })).body.feed.id;
      await withSearchDriver(driver, async () => {
        const schema = await api('get', '/feeds/schema', owner.accessToken);
        expect(schema.status).toBe(200);
        expect(FeedSchemaResponseSchema.safeParse(schema.body).success).toBe(true);
        expect(schema.body.conditions[8]).toEqual({ field: 'text', available: false, unavailableReason: reason, unavailableCode: code });

        const writes = [
          await api('post', '/feeds', owner.accessToken).send({ name: 'x', definition: textDefinition }),
          await api('patch', `/feeds/${id}`, owner.accessToken).send({ definition: textDefinition }),
        ];
        for (const res of writes) {
          expect(res.status).toBe(code === 'unreachable' ? 503 : 400);
          expect(res.body.error.keywordUnavailableCode).toBe(code);
          expect(res.text).not.toContain('secret');
          const schemaOfBody = code === 'unreachable' ? FeedServiceUnavailableErrorSchema : FeedValidationErrorSchema;
          expect(schemaOfBody.safeParse(res.body).success).toBe(true);
        }

        const details = await api('patch', `/feeds/${id}`, owner.accessToken).send({ visibility: 'private', name: 'kept', description: 'd' });
        expect([details.status, details.body.feed.visibility, details.body.feed.definition]).toEqual([200, 'private', textDefinition]);
        expect((await api('patch', `/feeds/${id}`, owner.accessToken).send({})).status).toBe(200);
        expect((await api('patch', `/feeds/${id}`, other.accessToken).send({ definition: textDefinition })).status).toBe(404);
      });
    });
  });
});
