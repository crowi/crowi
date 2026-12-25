import { SlackChannelListResponseSchema } from '@crowi/api-contract';
import type { FeedChannelDirectory, FeedChannelListResult } from '@crowi/plugin-api';
import { DriverRegistry } from 'src/plugin/registries';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

const definition = { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/feed-slack'] }], sort: { by: 'updatedAt', dir: 'desc' } };
const channels = [{ id: 'C0123456', name: 'daily', isMember: true }];

describe('Routes /api/feeds/{id}/notify/slack/channels', () => {
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let other: Awaited<ReturnType<typeof createTestUser>>;
  let reply: FeedChannelListResult;
  let shared: string;
  let hidden: string;
  let originalRegistries: typeof crowi.pluginRegistries;

  const listChannels = jest.fn(async () => reply);
  const installDirectory = (directory: FeedChannelDirectory | null) => {
    const feedChannel = new DriverRegistry<FeedChannelDirectory>('feed channel');
    if (directory) feedChannel.register('slack', directory, 'test');
    crowi.pluginRegistries = { ...(originalRegistries as NonNullable<typeof originalRegistries>), feedChannel };
  };

  const createFeed = async (visibility: 'private' | 'workspace') => {
    const res = await request(app).post('/api/feeds').set(authHeaders(owner.accessToken)).send({ name: 'Channels', definition, visibility });
    expect(res.status).toBe(201);
    return res.body.feed.id as string;
  };
  const get = (id: string, token: string) => request(app).get(`/api/feeds/${id}/notify/slack/channels`).set(authHeaders(token));

  beforeAll(async () => {
    originalRegistries = crowi.pluginRegistries;
    owner = await createTestUser({ name: 'Channel Owner', username: 'feedSlackOwner', email: 'feed-slack-owner@example.com' });
    other = await createTestUser({ name: 'Channel Other', username: 'feedSlackOther', email: 'feed-slack-other@example.com' });
    shared = await createFeed('workspace');
    hidden = await createFeed('private');
  });

  beforeEach(() => {
    reply = { ok: true, channels, truncated: false };
    listChannels.mockClear();
    installDirectory({ listChannels });
  });

  afterAll(() => {
    crowi.pluginRegistries = originalRegistries;
  });

  it('answers the owner with the list, uncached', async () => {
    const res = await get(shared, owner.accessToken);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body).toEqual({ available: true, reason: null, channels, truncated: false });
    expect(SlackChannelListResponseSchema.safeParse(res.body).success).toBe(true);
  });

  it('passes on nothing but id, name and membership', async () => {
    reply = { ok: true, channels: [{ ...channels[0], topic: 'secret' } as (typeof channels)[number]], truncated: true };

    expect((await get(shared, owner.accessToken)).body).toEqual({ available: true, reason: null, channels, truncated: true });
  });

  it('answers 200 with the reason when there is no list', async () => {
    reply = { ok: false, code: 'unsupported' };
    const refused = await get(shared, owner.accessToken);
    expect([refused.status, refused.body]).toEqual([200, { available: false, reason: 'unsupported', channels: [], truncated: false }]);

    installDirectory({ listChannels: async () => Promise.reject(new Error('broken plugin')) });
    expect((await get(shared, owner.accessToken)).body).toEqual({ available: false, reason: 'transient', channels: [], truncated: false });

    installDirectory(null);
    const missing = await get(shared, owner.accessToken);
    expect([missing.status, missing.body]).toEqual([200, { available: false, reason: 'not-configured', channels: [], truncated: false }]);
  });

  it('refuses a non-owner with 403 and hides an invisible feed with 404, without asking Slack', async () => {
    const forbidden = await get(shared, other.accessToken);
    expect([forbidden.status, forbidden.body.error.code]).toEqual([403, 'FORBIDDEN']);

    for (const id of [hidden, '507f1f77bcf86cd799439011', 'not-an-id']) {
      const res = await get(id, other.accessToken);
      expect([res.status, res.body.error.message]).toEqual([404, 'Feed not found']);
    }
    expect(listChannels).not.toHaveBeenCalled();
  });

  it('needs both feeds:write and pages:read', async () => {
    const scoped = (scopes: string[]) => createJwtUtil(crowi).signOauthAccessToken({ user: owner.user, scopes: scopes as never, clientId: 'crowi-cli' });

    expect((await request(app).get(`/api/feeds/${shared}/notify/slack/channels`)).status).toBe(401);
    for (const [scopes, requiredScope] of [
      [['feeds:write'], 'pages:read'],
      [['pages:read'], 'feeds:write'],
      [['feeds:read', 'pages:read'], 'feeds:write'],
    ] as const) {
      const res = await get(shared, scoped([...scopes]));
      expect([res.status, res.body.error.code, res.body.error.details.requiredScope]).toEqual([403, 'INSUFFICIENT_SCOPE', requiredScope]);
    }
    expect(listChannels).not.toHaveBeenCalled();
    expect((await get(shared, scoped(['feeds:write', 'pages:read']))).status).toBe(200);
  });
});
