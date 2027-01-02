import { FeedResponseSchema, FeedSchemaResponseSchema, type Scope } from '@crowi/api-contract';
import mongoose, { Types } from 'mongoose';
import request from 'supertest';

import {
  binding,
  captureNativeCalls,
  captureQueries,
  collectionOf,
  failQueriesOf,
  joinRole,
  newDriverFailure,
  publishPolicy,
  readPreferenceMode,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { asModelAuthority } from 'src/test/feed-services';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import type { LogRecord } from 'src/util/logger';
import * as logSink from 'src/util/logger-sink';

type Seeded = Awaited<ReturnType<typeof createTestUser>>;
type RoleKey = 'alpha' | 'beta' | 'gamma';

const ROOT = '/fx';
const sort = { by: 'updatedAt', dir: 'desc' };
const UNAVAILABLE = 'Role is not available to the caller.';
const under = { field: 'path', op: 'prefix', values: [ROOT] };

const roleDefinition = (roles: string[], extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  match: [under, { field: 'author', roles, ...extra }],
  sort,
});

describe('Routes /api/feeds with role conditions', () => {
  let admin: Seeded;
  let member: Seeded;
  let outsider: Seeded;
  let authorA: Seeded;
  let authorB: Seeded;
  const roles = {} as Record<RoleKey, string>;
  const names: Record<RoleKey, string> = { alpha: 'Alpha Team', beta: 'Beta Team', gamma: 'Gamma Team' };

  const createNamedRole = async (displayName: string): Promise<string> => {
    const { createRole } = await import('src/models/role');
    const created = await createRole(crowi, { displayName });
    if (created.kind !== 'created') throw new Error(`role fixture: ${created.kind}`);
    return created.role._id.toHexString();
  };
  const renameRole = (roleId: string, displayName: string) =>
    mongoose.connection
      .collection('roles')
      .updateOne({ _id: new Types.ObjectId(roleId) }, { $set: { displayName, normalizedName: displayName.toLowerCase() } });
  const join = (key: RoleKey, who: Seeded) => joinRole(crowi, new Types.ObjectId(roles[key]), who.user._id);

  const seedFeedRoles = async () => {
    const make = (username: string, isAdmin = false) => createTestUser({ name: username, username, email: `${username}@example.com`, admin: isAdmin });
    admin = await make('fxAdmin', true);
    member = await make('fxMember');
    outsider = await make('fxOutsider');
    authorA = await make('fxAuthorA');
    authorB = await make('fxAuthorB');
    for (const key of ['alpha', 'beta', 'gamma'] as const) roles[key] = await createNamedRole(names[key]);
    await join('alpha', member);
    await join('alpha', authorA);
    await join('beta', authorB);
    await join('gamma', admin);
    // Under the policy model a Page is readable only through its policy.
    const { _id: policyId } = await publishPolicy(crowi, [
      binding('user', admin.user._id, 'read'),
      binding('user', member.user._id, 'read'),
      binding('user', authorA.user._id, 'manage'),
    ]);
    await collectionOf('pages').insertMany(
      [authorA, authorB, outsider].map((author, i) => ({
        path: `${ROOT}/${author.user.username}`,
        status: 'published',
        grant: 1,
        grantedUsers: [],
        creator: author.user._id,
        lastUpdateUser: author.user._id,
        redirectTo: null,
        effectiveAccessPolicyId: policyId,
        authorizationPath: `${ROOT}/${author.user.username}`,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date(Date.UTC(2026, 2, 1, 0, i)),
      })),
    );
  };

  beforeAll(seedFeedRoles);

  afterAll(async () => {
    await resetNonRootPolicies();
  });

  const oauth = (who: Seeded, scopes: Scope[]) => createJwtUtil(crowi).signOauthAccessToken({ user: who.user, scopes, clientId: 'crowi-cli' });
  const personalAccessToken = async (who: Seeded, scopes: Scope[]) => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: who.user._id, name: `feed roles ${scopes.join(' ')}`, scopes });
    return token;
  };
  const get = (path: string, token: string) => request(app).get(`/api${path}`).set(authHeaders(token));
  const post = (path: string, token: string, body: object) => request(app).post(`/api${path}`).set(authHeaders(token)).send(body);
  const patch = (path: string, token: string, body: object) => request(app).patch(`/api${path}`).set(authHeaders(token)).send(body);

  const schemaRoles = async (token: string): Promise<string[]> => {
    const res = await get('/feeds/schema', token);
    expect(res.status).toBe(200);
    expect(FeedSchemaResponseSchema.safeParse(res.body).success).toBe(true);
    return res.body.roles.map((role: { name: string }) => role.name);
  };
  const createFeed = async (token: string, definition: object, extra: Record<string, unknown> = {}) => {
    const res = await post('/feeds', token, { name: 'roles', definition, ...extra });
    expect(res.status).toBe(201);
    expect(FeedResponseSchema.safeParse(res.body).success).toBe(true);
    return res.body.feed as { id: string; definition: { match: Record<string, unknown>[] }; degraded?: unknown };
  };
  const pathsOf = (body: { items: { path: string }[] }) => body.items.map((item) => item.path.slice(ROOT.length + 1)).sort();
  const storedDefinition = async (feedId: string) => JSON.parse(JSON.stringify((await crowi.model('Feed').findById(feedId).lean())?.definition));

  it('lists every role only for an active administrator holding roles:read, and otherwise the caller own roles', async () => {
    const every = ['Alpha Team', 'Beta Team', 'Gamma Team'];
    await asModelAuthority(async () => {
      const capture = captureQueries();
      try {
        const res = await get('/feeds/schema', admin.accessToken);
        expect(res.body.roles).toEqual(every.map((name, i) => ({ id: roles[(['alpha', 'beta', 'gamma'] as const)[i]], name })));
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.body.conditions.find((c: { field: string }) => c.field === 'author.roles')).toEqual({ field: 'author.roles', available: true });
      } finally {
        capture.restore();
      }
      expect(capture.records.filter((r) => r.model === 'RoleMembership' || (r.model === 'Role' && r.op.startsWith('count')))).toEqual([]);

      expect(await schemaRoles(oauth(admin, ['feeds:read', 'roles:read']))).toEqual(every);
      expect(await schemaRoles(await personalAccessToken(admin, ['feeds:read', 'roles:read']))).toEqual(every);
      expect(await schemaRoles(await personalAccessToken(admin, ['feeds:read']))).toEqual(['Gamma Team']);
      for (const scopes of [['feeds:read'], ['feeds:write'], ['read'], ['read', 'write'], ['pages:read', 'feeds:read']] as Scope[][]) {
        expect(await schemaRoles(oauth(admin, scopes))).toEqual(['Gamma Team']);
      }
      expect(await schemaRoles(oauth(member, ['feeds:read', 'roles:read']))).toEqual(['Alpha Team']);
      expect(await schemaRoles(outsider.accessToken)).toEqual([]);
      expect((await get('/feeds/schema', oauth(admin, ['roles:read']))).status).toBe(403);
    });

    const legacy = await get('/feeds/schema', admin.accessToken);
    expect(legacy.body.roles).toEqual([]);
    expect(legacy.body.conditions.find((c: { field: string }) => c.field === 'author.roles').available).toBe(false);
  });

  it('hides a role saved on the web from the same administrator credential without roles:read', async () => {
    await asModelAuthority(async () => {
      const feed = await createFeed(admin.accessToken, roleDefinition([names.beta]), { visibility: 'workspace' });
      for (const scopes of [
        ['read', 'pages:read'],
        ['pages:read', 'feeds:read'],
      ] as Scope[][]) {
        const token = oauth(admin, scopes);
        const detail = await get(`/feeds/${feed.id}`, token);
        expect(detail.body.feed.definition.match[1]).toEqual({ field: 'author', roles: [{ hidden: true }] });
        expect(detail.body.feed.degraded).toEqual({ clauses: ['match.1.roles'] });
        expect(detail.text).not.toContain(roles.beta);
        expect(detail.text).not.toContain(names.beta);

        const capture = captureQueries();
        try {
          const items = await get(`/feeds/${feed.id}/items`, token);
          expect([items.status, items.body.items, items.body.degraded]).toEqual([200, [], { clauses: ['match.1.roles'] }]);
        } finally {
          capture.restore();
        }
        expect(capture.records.filter((r) => r.model === 'UserAuthorizationState' && JSON.stringify(r.filter).includes('$in'))).toEqual([]);

        const invisible = await post('/feeds/preview', token, { definition: roleDefinition([names.beta]) });
        const unknown = await post('/feeds/preview', token, { definition: roleDefinition(['No Such Team']) });
        expect([invisible.status, invisible.body]).toEqual([400, unknown.body]);
      }

      const allowed = await get(`/feeds/${feed.id}/items`, oauth(admin, ['pages:read', 'feeds:read', 'roles:read']));
      expect(pathsOf(allowed.body)).toEqual(['fxAuthorB']);
      expect(allowed.body.degraded).toBeUndefined();
    });
  });

  it('reads administrator status from the primary, not from the authenticated user', async () => {
    const User = crowi.model('User');
    await asModelAuthority(async () => {
      const feed = await createFeed(admin.accessToken, roleDefinition([names.beta]), { visibility: 'workspace' });
      const stale = await User.findById(admin.user._id);
      await collectionOf('users').updateOne({ _id: admin.user._id }, { $set: { admin: false } });
      const original = User.findById.bind(User);
      const spy = jest
        .spyOn(User, 'findById')
        .mockImplementation(((id: unknown) => (String(id) === String(admin.user._id) ? Promise.resolve(stale) : original(id as never))) as never);
      try {
        for (const token of [admin.accessToken, oauth(admin, ['pages:read', 'feeds:read', 'roles:read'])]) {
          const capture = captureQueries();
          try {
            expect(await schemaRoles(token)).toEqual(['Gamma Team']);
          } finally {
            capture.restore();
          }
          const check = capture.records.find((r) => r.model === 'User' && r.filter.admin === true);
          expect(check && readPreferenceMode(check)).toBe('primary');

          const detail = await get(`/feeds/${feed.id}`, token);
          expect(detail.body.feed.definition.match[1]).toEqual({ field: 'author', roles: [{ hidden: true }] });
          const items = await get(`/feeds/${feed.id}/items`, token);
          expect([items.body.items, items.body.degraded]).toEqual([[], { clauses: ['match.1.roles'] }]);
          expect((await post('/feeds/preview', token, { definition: roleDefinition([names.beta]) })).status).toBe(400);
        }
      } finally {
        spy.mockRestore();
        await collectionOf('users').updateOne({ _id: admin.user._id }, { $set: { admin: true } });
      }
    });
  });

  it('refuses every role it cannot use in one way, and keeps the saved id through a rename and a reused name', async () => {
    const chosen = await createNamedRole('Reused Team');
    const other = await createNamedRole('Other Team');
    const inactive = await createNamedRole('Retired Team');
    await mongoose.connection.collection('roles').updateOne({ _id: new Types.ObjectId(inactive) }, { $set: { status: 'inactive' } });
    await joinRole(crowi, new Types.ObjectId(other), authorB.user._id);

    await asModelAuthority(async () => {
      const feed = await createFeed(admin.accessToken, roleDefinition(['Reused Team'], { expectedRoleIds: [chosen] }));
      expect((await storedDefinition(feed.id)).match[1]).toEqual({ field: 'author', roles: [chosen] });
      expect(feed.definition.match[1]).toEqual({ field: 'author', roles: [{ id: chosen, name: 'Reused Team' }] });

      const refusals = [
        { token: member.accessToken, definition: roleDefinition([names.beta]) },
        { token: member.accessToken, definition: roleDefinition(['No Such Team']) },
        { token: admin.accessToken, definition: roleDefinition(['Retired Team']) },
        { token: admin.accessToken, definition: roleDefinition(['everyone']) },
        { token: admin.accessToken, definition: roleDefinition([names.alpha], { expectedRoleIds: [chosen] }) },
      ];
      const expected = { definition: [`definition.match.1.roles.0: ${UNAVAILABLE}`] };
      for (const { token, definition } of refusals) {
        for (const res of [await post('/feeds', token, { name: 'x', definition }), await post('/feeds/preview', token, { definition })]) {
          expect([res.status, res.body.error.details.fieldErrors]).toEqual([400, expected]);
        }
      }
      expect((await patch(`/feeds/${feed.id}`, admin.accessToken, { definition: roleDefinition(['No Such Team']) })).body.error.details.fieldErrors).toEqual(
        expected,
      );

      const trace = async (name: string) => {
        const capture = captureQueries();
        try {
          await post('/feeds/preview', member.accessToken, { definition: roleDefinition([name]) });
        } finally {
          capture.restore();
        }
        return capture.records.map(({ op, model, filter }) => [op, model, JSON.stringify(filter)]);
      };
      expect(await trace(names.beta)).toEqual(await trace('No Such Team'));

      await renameRole(chosen, 'Renamed Team');
      await renameRole(other, 'Reused Team');
      const stale = roleDefinition(['Reused Team'], { expectedRoleIds: [chosen] });
      expect((await patch(`/feeds/${feed.id}`, admin.accessToken, { definition: stale })).status).toBe(400);
      expect((await post('/feeds/preview', admin.accessToken, { definition: stale })).status).toBe(400);
      expect((await storedDefinition(feed.id)).match[1].roles).toEqual([chosen]);
      expect((await get(`/feeds/${feed.id}`, admin.accessToken)).body.feed.definition.match[1].roles).toEqual([{ id: chosen, name: 'Renamed Team' }]);
      expect((await get(`/feeds/${feed.id}/items`, admin.accessToken)).body.items).toEqual([]);

      const latest = await patch(`/feeds/${feed.id}`, admin.accessToken, {
        definition: roleDefinition(['Renamed Team'], { expectedRoleIds: [chosen] }),
      });
      expect(latest.status).toBe(200);
      expect(latest.text).not.toContain('expectedRoleIds');
      expect((await storedDefinition(feed.id)).match[1]).toEqual({ field: 'author', roles: [chosen] });
    });
  });

  it('keeps a stored condition on a metadata-only update and removes it with a path-only definition, under either authority', async () => {
    const pathOnly = { schemaVersion: 1, match: [under], sort };
    const feed = await asModelAuthority(async () => {
      const saved = await createFeed(member.accessToken, roleDefinition([names.alpha]));
      expect(pathsOf((await get(`/feeds/${saved.id}/items`, member.accessToken)).body)).toEqual(['fxAuthorA']);
      return saved;
    });
    const owner = member.accessToken;
    const renamed = await patch(`/feeds/${feed.id}`, owner, { description: 'kept' });
    expect([renamed.status, renamed.body.feed.degraded]).toEqual([200, { clauses: ['match.1.roles'], roleConditionsUnavailable: true }]);
    expect((await storedDefinition(feed.id)).match[1].roles).toEqual([roles.alpha]);

    const replaced = await patch(`/feeds/${feed.id}`, owner, { definition: pathOnly });
    expect([replaced.status, replaced.body.feed.degraded]).toEqual([200, undefined]);
    expect(await storedDefinition(feed.id)).toEqual(pathOnly);
    expect((await get(`/feeds/${feed.id}`, owner)).body.feed.definition).toEqual(pathOnly);
    const items = await get(`/feeds/${feed.id}/items`, owner);
    expect([pathsOf(items.body), items.body.degraded]).toEqual([['fxAuthorA', 'fxAuthorB', 'fxOutsider'], undefined]);
  });

  it('tells an owner who lost the membership only that a role is hidden', async () => {
    const lost = await createNamedRole('Lost Team');
    await joinRole(crowi, new Types.ObjectId(lost), outsider.user._id);
    await asModelAuthority(async () => {
      const feed = await createFeed(outsider.accessToken, roleDefinition(['Lost Team']));
      await collectionOf('userauthorizationstates').updateOne({ userId: outsider.user._id }, { $pull: { roleIds: new Types.ObjectId(lost) } as never });
      const detail = await get(`/feeds/${feed.id}`, outsider.accessToken);
      expect(detail.body.feed.definition.match[1].roles).toEqual([{ hidden: true }]);
      expect(detail.body.feed.degraded).toEqual({ clauses: ['match.1.roles'] });
    });
  });

  const audienceErrors = (res: request.Response) => [res.status, res.body.error.details.fieldErrors];
  const restrictedBody = (audience: object) => ({ name: 'shared', definition: { schemaVersion: 1, match: [under], sort }, visibility: 'restricted', audience });

  it('resolves the names of an audience as it resolves the authors of a condition', async () => {
    const audience = (users: string[], roleNames: string[], extra: object = {}) => restrictedBody({ users, roles: roleNames, ...extra });
    const legacy = await post('/feeds', member.accessToken, audience([], [names.alpha]));
    expect(audienceErrors(legacy)).toEqual([400, { audience: ['audience.roles.0: Role conditions require page access policies.'] }]);

    await asModelAuthority(async () => {
      for (const [body, message] of [
        [audience(['no-such-user'], []), 'audience.users.0: no user named "no-such-user"'],
        [audience([], [names.beta]), `audience.roles.0: ${UNAVAILABLE}`],
        [audience([], [names.alpha], { expectedRoleIds: [roles.beta] }), `audience.roles.0: ${UNAVAILABLE}`],
      ] as const) {
        expect(audienceErrors(await post('/feeds', member.accessToken, body))).toEqual([400, { audience: [message] }]);
      }
    });
  });

  it('names a shared role and a deleted user to the owner only as far as they can be named, and keeps what it hides', async () => {
    const User = crowi.model('User');
    await asModelAuthority(async () => {
      const created = await post('/feeds', admin.accessToken, restrictedBody({ users: ['fxAuthorB'], roles: [names.beta] }));
      expect(created.status).toBe(201);
      const id = created.body.feed.id as string;
      const named = [{ id: roles.beta, name: names.beta }];
      expect(created.body.feed.audience.roles).toEqual(named);
      expect((await get(`/feeds/${id}`, admin.accessToken)).body.feed.audience.roles).toEqual(named);
      expect((await patch(`/feeds/${id}`, admin.accessToken, { name: 'renamed' })).body.feed.audience.roles).toEqual(named);
      const stale = await patch(`/feeds/${id}`, admin.accessToken, { name: 'x', version: 0 });
      expect([stale.status, stale.body.error.details.feed.audience.roles]).toEqual([409, named]);

      // Without roles:read an administrator selects only their own Roles.
      const connector = oauth(admin, ['feeds:read', 'feeds:write']);
      await collectionOf('users').updateOne({ _id: authorB.user._id }, { $set: { status: User.STATUS_DELETED } });
      try {
        const kept = await patch(`/feeds/${id}`, connector, { name: 'kept' });
        expect(kept.body.feed.audience).toEqual({
          users: [{ id: String(authorB.user._id), username: '', name: '', deleted: true }],
          roles: [{ hidden: true }],
        });
        expect(kept.body.feed.degraded).toBeUndefined();
        expect(kept.text).not.toContain(roles.beta);
        expect((await crowi.model('Feed').findById(id).lean())?.sharedWith?.roleIds.map(String)).toEqual([roles.beta]);
      } finally {
        await collectionOf('users').updateOne({ _id: authorB.user._id }, { $set: { status: authorB.user.status } });
      }
    });
  });

  it.each([
    ['a driver failure', () => newDriverFailure()],
    ['an expired time limit', () => new mongoose.mongo.MongoServerError({ message: 'exceeded time limit 0123456789abcdef', code: 50 })],
  ])('answers 500, not an empty result, on %s of the membership read', async (_label, makeFailure) => {
    await asModelAuthority(async () => {
      const feed = await createFeed(admin.accessToken, roleDefinition([names.beta]));
      for (const send of [
        () => post('/feeds/preview', admin.accessToken, { definition: roleDefinition([names.beta]) }),
        () => get(`/feeds/${feed.id}/items`, admin.accessToken),
      ]) {
        const records: LogRecord[] = [];
        const logged: unknown[] = [];
        const sink = jest.spyOn(logSink, 'write').mockImplementation((record) => {
          records.push(record);
          logged.push(JSON.stringify(record));
        });
        // Driver level, because a second spy on Query#exec would replace the first.
        const capture = captureNativeCalls(['find']);
        const failing = failQueriesOf('UserAuthorizationState', makeFailure());
        try {
          const res = await send();
          expect([res.status, res.body]).toEqual([500, { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } }]);
        } finally {
          failing.restore();
          capture.restore();
          sink.mockRestore();
        }
        expect(capture.calls.filter((call) => call.collection === 'pages')).toEqual([]);
        expect(records.map((r) => r.namespace)).toContain('crowi:hono:onError');
        expect(logged.join()).not.toMatch(/0123456789abcdef|MongoServerError|not authorized|time limit/);
      }
    });
  });
});
