/** Who sees a restricted feed, and how its audience is written. */
import type { CreateFeedRequest, UpdateFeedRequest } from '@crowi/api-contract';
import { Types } from 'mongoose';

import { createFeedRoleReader } from 'src/adapters/mongoose/feed-role-reader';
import type { FeedSharedWith } from 'src/repository/feed-repository';
import { createMongooseFeedRepository } from 'src/repository/mongoose/feed-repository';
import { createMongooseUserRepository } from 'src/repository/mongoose/user-repository';
import { captureQueries, collectionOf, deactivateRoleAs, joinRole, makeRole, newId } from 'src/test/authorization-fixtures';
import { asModelAuthority, buildFeedServices } from 'src/test/feed-services';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';

import { canViewFeed } from './feed';
import { createFeedDeliveryServices, type FeedDeliveryDependencies } from './feed-delivery';

const DEFINITION: CreateFeedRequest['definition'] = {
  schemaVersion: 1,
  match: [{ field: 'path', op: 'prefix', values: ['/audience'] }],
  sort: { by: 'updatedAt', dir: 'desc' },
};
const NOBODY: FeedSharedWith = { userIds: [], roleIds: [] };

type Who = 'owner' | 'direct' | 'member' | 'former' | 'outsider' | 'admin';

describe('feed audience', () => {
  const users = {} as Record<Who, { id: string; username: string }>;
  let team: Types.ObjectId;
  let retired: Types.ObjectId;
  let teamName: string;

  const repository = () => createMongooseFeedRepository(crowi.model('Feed'));
  const roleReader = () => createFeedRoleReader(crowi);
  const roleIdsOf = (who: Who) => roleReader().readViewerRoleIds(users[who].id);

  const seed = (name: string, visibility: 'private' | 'restricted' | 'workspace', sharedWith: FeedSharedWith = NOBODY, owner: Who = 'owner') =>
    repository().create({ ownerId: users[owner].id, name, description: null, visibility, sharedWith, definition: DEFINITION });

  const actor = (who: Who) => ({ actorId: users[who].id, hasRolesReadScope: false });
  const get = (who: Who, feedId: string) => buildFeedServices().getFeed({ ...actor(who), feedId });
  const listNames = async (who: Who, scope: 'mine' | 'shared' | 'all') => {
    const result = await buildFeedServices().listFeeds({ actorId: users[who].id, query: { scope, limit: 50 } });
    if (result.kind !== 'ok') throw new Error(result.kind);
    return result.response.feeds.map((feed) => feed.name).sort();
  };
  const unreadFeedIds = async (who: Who) =>
    (await buildFeedServices().countUnreadForVisibleFeeds({ ...actor(who), now: new Date() })).counts.map((c) => c.feedId);

  const changeRole = async (who: Who, roleId: Types.ObjectId) => {
    const { assessManagerLoss, compareAndSetRoleIds, readUserAuthorizationState } = await import('src/models/user-authorization-state');
    const userId = new Types.ObjectId(users[who].id);
    const state = await readUserAuthorizationState(crowi, userId);
    const { assessment } = await assessManagerLoss(crowi, { roleId, userId, expectedGeneration: state.generation });
    const result = await compareAndSetRoleIds(crowi, {
      kind: 'remove',
      operationId: newId(),
      userId,
      expectedGeneration: state.generation,
      roleId,
      assessment,
    });
    if (result.kind !== 'accepted') throw new Error(`role removal: ${result.kind}`);
  };

  beforeAll(async () => {
    for (const who of ['owner', 'direct', 'member', 'former', 'outsider', 'admin'] as const) {
      const username = `aud-${who}`;
      const { user } = await createTestUser({ name: username, username, email: `${username}@example.com`, admin: who === 'admin' });
      users[who] = { id: user._id.toHexString(), username };
    }
    team = await makeRole(crowi, 'audience-team');
    retired = await makeRole(crowi, 'audience-retired');
    teamName = (await collectionOf('roles').findOne({ _id: team }))?.displayName as string;
    await joinRole(crowi, team, new Types.ObjectId(users.owner.id));
    await joinRole(crowi, team, new Types.ObjectId(users.member.id));
    // A Role with members cannot be deactivated: the membership left over is written afterwards.
    expect(await deactivateRoleAs(crowi, retired)).toBe('deactivated');
    await joinRole(crowi, retired, new Types.ObjectId(users.former.id));
  });

  beforeEach(async () => {
    await crowi.model('Feed').deleteMany({});
  });

  describe('visibility', () => {
    const seedMatrix = async () => {
      const shared = (userIds: Who[], roleIds: Types.ObjectId[] = []) => ({
        userIds: userIds.map((who) => users[who].id),
        roleIds: roleIds.map((id) => id.toHexString()),
      });
      return [
        await seed('private', 'private'),
        await seed('workspace', 'workspace'),
        await seed('direct', 'restricted', shared(['direct'])),
        await seed('role', 'restricted', shared([], [team])),
        await seed('retired-role', 'restricted', shared([], [retired])),
        await seed('nobody', 'restricted'),
        await seed('outsiders-private', 'private', NOBODY, 'outsider'),
      ];
    };
    const EXPECTED: Record<Who, string[]> = {
      owner: ['direct', 'nobody', 'private', 'retired-role', 'role', 'workspace'],
      direct: ['direct', 'workspace'],
      member: ['role', 'workspace'],
      former: ['workspace'],
      outsider: ['outsiders-private', 'workspace'],
      admin: ['workspace'],
    };

    it('decides the same for one feed, every list scope and canViewFeed', async () => {
      await asModelAuthority(async () => {
        const feeds = await seedMatrix();
        for (const who of Object.keys(EXPECTED) as Who[]) {
          const viewer = { userId: users[who].id, roleIds: await roleIdsOf(who) };
          const visible = feeds.filter((feed) => canViewFeed(feed, viewer));
          expect(visible.map((feed) => feed.name).sort()).toEqual(EXPECTED[who]);
          for (const feed of feeds) {
            expect((await get(who, feed.id)).kind).toBe(visible.includes(feed) ? 'ok' : 'not-found');
          }
          expect(await listNames(who, 'all')).toEqual(EXPECTED[who]);
          expect(await listNames(who, 'mine')).toEqual(
            feeds
              .filter((feed) => feed.ownerId === users[who].id)
              .map((feed) => feed.name)
              .sort(),
          );
          expect(await listNames(who, 'shared')).toEqual(
            visible
              .filter((feed) => !(feed.visibility === 'private' && feed.ownerId === users[who].id))
              .map((feed) => feed.name)
              .sort(),
          );
          expect((await unreadFeedIds(who)).sort()).toEqual(visible.map((feed) => feed.id).sort());
        }
      });
    });

    it('matches no stored Role without the policy model', async () => {
      const feed = await seed('role', 'restricted', { userIds: [], roleIds: [team.toHexString()] });

      await asModelAuthority(async () => {
        expect(await roleIdsOf('member')).toEqual([team.toHexString()]);
        expect((await get('member', feed.id)).kind).toBe('ok');
      });

      expect(await roleIdsOf('member')).toEqual([]);
      expect((await get('member', feed.id)).kind).toBe('not-found');
      expect(await listNames('member', 'all')).toEqual([]);
      expect(await unreadFeedIds('member')).toEqual([]);
    });

    it('does not count an inactive Role', async () => {
      await asModelAuthority(async () => {
        expect(await roleIdsOf('former')).toEqual([]);
      });
    });

    it('stops and resumes on the next request and notification as a member leaves and rejoins the Role', async () => {
      const notified = jest.fn(async () => 'bell');
      const deliver = async (feedId: string) => {
        const claimNext = jest.fn().mockResolvedValueOnce({ id: 'row', feedId, target: 'crowi', slotKey: 'slot', attempts: 1 }).mockResolvedValue(null);
        const services = createFeedDeliveryServices({
          feeds: repository(),
          settings: { findEnabled: async () => [] },
          deliveries: { sweepExhausted: async () => [], claimNext, markSent: async () => true, markSkipped: async () => true },
          prefs: {
            listEnabledFeedIds: async () => [],
            findEnabledByFeed: async () => [{ userId: users.member.id, feedId, enabledAt: new Date(0), cursor: null }],
            advanceCursor: async () => true,
            markNotified: async () => undefined,
          },
          notifications: { createFeedDigest: notified },
          users: createMongooseUserRepository(crowi.model('User')),
          roleReader: roleReader(),
          evaluate: async () => ({
            kind: 'ok',
            candidates: [{ id: newId().toHexString() }],
            totalItems: 1,
            truncated: false,
            newest: { updatedAt: new Date(), id: newId().toHexString() },
            hasRaw: true,
          }),
          now: () => new Date(),
          leaseOwner: 'test',
        } as unknown as FeedDeliveryDependencies);
        notified.mockClear();
        await services.tick({ feedScanCursor: null });
        return notified.mock.calls.length;
      };

      await asModelAuthority(async () => {
        const feed = await seed('role', 'restricted', { userIds: [], roleIds: [team.toHexString()] });
        expect(await deliver(feed.id)).toBe(1);

        await changeRole('member', team);
        try {
          expect((await get('member', feed.id)).kind).toBe('not-found');
          expect(await listNames('member', 'all')).toEqual([]);
          expect(await unreadFeedIds('member')).toEqual([]);
          expect(await deliver(feed.id)).toBe(0);
        } finally {
          await joinRole(crowi, team, new Types.ObjectId(users.member.id));
        }

        expect((await get('member', feed.id)).kind).toBe('ok');
        expect(await deliver(feed.id)).toBe(1);
      });
    });
  });

  describe('writes', () => {
    const create = async (body: Omit<CreateFeedRequest, 'name' | 'definition'>) => {
      const result = await buildFeedServices().createFeed({ ...actor('owner'), request: { name: 'feed', definition: DEFINITION, ...body } });
      if (result.kind !== 'ok') throw new Error(JSON.stringify(result));
      return result.response.feed.id;
    };
    const update = (feedId: string, request: UpdateFeedRequest) => buildFeedServices().updateFeed({ ...actor('owner'), feedId, request });
    const stored = async (feedId: string) => {
      const record = await repository().findById(feedId);
      return { visibility: record?.visibility, sharedWith: record?.sharedWith };
    };
    const audience = (names: string[], roles: string[] = []) => ({ users: names, roles });
    const refusal = (field: string, message: string) => ({ kind: 'validation-error', details: { fieldErrors: { [field]: [message] }, formErrors: [] } });
    const ONLY_RESTRICTED = refusal('audience', 'audience: only for a restricted feed');
    const NEEDS_ENTRY = refusal('audience', 'audience: needs at least one user or role');
    const toDirect = () => ({ visibility: 'restricted', sharedWith: { userIds: [users.direct.id], roleIds: [] } });
    const restricted = () => create({ visibility: 'restricted', audience: audience([users.direct.username]) });

    it('stores the resolved ids without duplicates or the owner, and shows the audience to the owner', async () => {
      await asModelAuthority(async () => {
        const names = [users.direct.username, users.direct.username, users.owner.username];
        const result = await buildFeedServices().createFeed({
          ...actor('owner'),
          request: { name: 'feed', definition: DEFINITION, visibility: 'restricted', audience: audience(names, [teamName, teamName]) },
        });
        if (result.kind !== 'ok') throw new Error(JSON.stringify(result));
        expect(await stored(result.response.feed.id)).toEqual({
          visibility: 'restricted',
          sharedWith: { userIds: [users.direct.id], roleIds: [team.toHexString()] },
        });
        expect(result.response.feed.audience).toEqual({
          users: [{ id: users.direct.id, username: users.direct.username, name: users.direct.username }],
          roles: [{ id: team.toHexString(), name: teamName }],
        });
        const other = await get('direct', result.response.feed.id);
        expect(other).toMatchObject({ kind: 'ok' });
        expect(other).not.toHaveProperty('response.feed.audience');
      });
    });

    it('refuses an audience that does not fit the visibility or names nobody', async () => {
      const base = { ...actor('owner'), request: { name: 'feed', definition: DEFINITION } };
      const attempt = (body: Partial<CreateFeedRequest>) =>
        buildFeedServices().createFeed({ ...base, request: { ...base.request, visibility: 'restricted', ...body } });
      expect(await attempt({ visibility: 'private', audience: audience([users.direct.username]) })).toEqual(ONLY_RESTRICTED);
      expect(await attempt({})).toEqual(NEEDS_ENTRY);
      expect(await attempt({ audience: audience([users.owner.username]) })).toEqual(NEEDS_ENTRY);
      expect(await attempt({ audience: audience(['nobody-here']) })).toEqual(refusal('audience', 'audience.users.0: no user named "nobody-here"'));
      expect(await attempt({ audience: audience([], [teamName]) })).toEqual(
        refusal('audience', 'audience.roles.0: Role conditions require page access policies.'),
      );
      await asModelAuthority(async () => {
        expect(await attempt({ audience: { users: [], roles: [teamName], expectedRoleIds: [newId().toHexString()] } })).toEqual(
          refusal('audience', 'audience.roles.0: Role is not available to the caller.'),
        );
      });
      expect(await crowi.model('Feed').countDocuments({})).toBe(0);
    });

    it('leaves the audience of a restricted feed for an empty request or for naming restricted again', async () => {
      const feedId = await restricted();
      for (const request of [{}, { visibility: 'restricted' as const }]) {
        expect((await update(feedId, request)).kind).toBe('ok');
        expect(await stored(feedId)).toEqual(toDirect());
      }
      expect((await update(feedId, { name: 'renamed' })).kind).toBe('ok');
      expect(await stored(feedId)).toEqual(toDirect());
    });

    it('replaces the audience, or empties it on leaving restricted', async () => {
      const feedId = await restricted();
      expect((await update(feedId, { audience: audience([users.member.username]) })).kind).toBe('ok');
      expect(await stored(feedId)).toEqual({ visibility: 'restricted', sharedWith: { userIds: [users.member.id], roleIds: [] } });

      expect((await update(feedId, { visibility: 'workspace' })).kind).toBe('ok');
      expect(await stored(feedId)).toEqual({ visibility: 'workspace', sharedWith: NOBODY });

      expect((await update(feedId, { visibility: 'private' })).kind).toBe('ok');
      expect(await stored(feedId)).toEqual({ visibility: 'private', sharedWith: NOBODY });

      expect((await update(feedId, { visibility: 'restricted', audience: audience([users.direct.username]) })).kind).toBe('ok');
      expect(await stored(feedId)).toEqual(toDirect());
    });

    it('refuses the other combinations and stores nothing', async () => {
      const privateId = await create({ visibility: 'private' });
      const restrictedId = await restricted();
      const names = audience([users.direct.username]);
      expect(await update(privateId, { visibility: 'restricted' })).toEqual(refusal('visibility', 'visibility: restricted needs audience'));
      expect(await update(privateId, { audience: names })).toEqual(ONLY_RESTRICTED);
      for (const visibility of ['private', 'workspace'] as const) {
        expect(await update(privateId, { visibility, audience: names })).toEqual(ONLY_RESTRICTED);
        expect(await update(restrictedId, { visibility, audience: names })).toEqual(ONLY_RESTRICTED);
      }
      expect(await update(restrictedId, { audience: audience([]) })).toEqual(NEEDS_ENTRY);
      expect(await update(privateId, { visibility: 'restricted', audience: audience([]) })).toEqual(NEEDS_ENTRY);
      expect(await stored(privateId)).toEqual({ visibility: 'private', sharedWith: NOBODY });
      expect(await stored(restrictedId)).toEqual(toDirect());
    });

    it('writes the visibility and the audience in one update', async () => {
      const feedId = await restricted();
      const spy = jest.spyOn(crowi.model('Feed'), 'findOneAndUpdate');
      const capture = captureQueries();
      try {
        await update(feedId, { visibility: 'private' });
        expect(capture.records.filter((r) => r.model === 'Feed' && r.op !== 'findOne').map((r) => r.op)).toEqual(['findOneAndUpdate']);
        expect(spy.mock.calls.map((call) => (call[1] as { $set: unknown }).$set)).toEqual([{ visibility: 'private', sharedWith: NOBODY }]);
      } finally {
        capture.restore();
        spy.mockRestore();
      }
    });
  });
});
