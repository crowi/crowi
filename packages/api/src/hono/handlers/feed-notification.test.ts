import { FeedNotificationSettingsResponseSchema } from '@crowi/api-contract';
import type {
  FeedChannelDirectory,
  FeedChannelResolveResult,
  FeedDigest,
  FeedDigestDriver,
  FeedDigestFailureCode,
  FeedDigestSendResult,
} from '@crowi/plugin-api';
import { Types } from 'mongoose';
import { DriverRegistry } from 'src/plugin/registries';
import { collectionOf, joinRole, makeRole } from 'src/test/authorization-fixtures';
import { asModelAuthority } from 'src/test/feed-services';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

const definition = { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/feed-notify'] }], sort: { by: 'updatedAt', dir: 'desc' } };
const channel = { id: 'C0123456' };
/** What Slack says each id is; an id not listed cannot be chosen. */
const SLACK: Record<string, { name: string; isPrivate: boolean }> = {
  C0123456: { name: 'daily', isPrivate: false },
  C9999999: { name: 'other', isPrivate: false },
  G0000001: { name: 'dev-leads', isPrivate: true },
};
const destination = { id: channel.id, name: 'daily' };
const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Feed not found' } };

describe('Routes /api/feeds/{id}/notify', () => {
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let other: Awaited<ReturnType<typeof createTestUser>>;
  let sent: FeedDigest[];
  let reply: FeedDigestSendResult;
  let originalRegistries: typeof crowi.pluginRegistries;

  const driver: FeedDigestDriver = {
    sendDigest: async (digest) => {
      sent.push(digest);
      return reply;
    },
  };
  /** A failure for every id while set. */
  let resolveFailure: FeedDigestFailureCode | null;
  const resolveFromSlack = async ({ id }: { id: string; viewerEmail: string | null }): Promise<FeedChannelResolveResult> => {
    if (resolveFailure) return { ok: false, code: resolveFailure };
    const found = SLACK[id];
    return found ? { ok: true, channel: { id, isMember: true, ...found } } : { ok: false, code: 'not-selectable' };
  };
  const resolveChannel = jest.fn(resolveFromSlack);
  const directory: FeedChannelDirectory = {
    listChannels: async () => ({ ok: true, channels: [], truncated: false, privateChannels: 'included' }),
    resolveChannel,
    inspectChannel: jest.fn(async () => ({ ok: false as const, code: 'transient' as const })),
  };
  const installDriver = (installed: boolean, withDirectory = true) => {
    const feedDigest = new DriverRegistry<FeedDigestDriver>('feed digest');
    if (installed) feedDigest.register('slack', driver, 'test');
    const feedChannel = new DriverRegistry<FeedChannelDirectory>('feed channel');
    if (withDirectory) feedChannel.register('slack', directory, 'test');
    crowi.pluginRegistries = { ...(originalRegistries as NonNullable<typeof originalRegistries>), feedDigest, feedChannel };
  };

  beforeAll(async () => {
    originalRegistries = crowi.pluginRegistries;
    owner = await createTestUser({ name: 'Notify Owner', username: 'feedNotifyOwner', email: 'feed-notify-owner@example.com' });
    other = await createTestUser({ name: 'Notify Other', username: 'feedNotifyOther', email: 'feed-notify-other@example.com' });
    await crowi.model('User').updateOne({ _id: owner.user._id }, { $set: { lang: 'ja' } });
    await createPageViaApi(owner.accessToken, '/feed-notify/one', 'An opening sentence.');
    for (const name of ['FeedNotification', 'FeedNotificationPref', 'FeedDelivery'] as const) await crowi.model(name).init();
  });

  beforeEach(async () => {
    sent = [];
    reply = { ok: true };
    resolveFailure = null;
    resolveChannel.mockClear();
    installDriver(true);
    for (const name of ['Feed', 'FeedNotification', 'FeedNotificationPref', 'FeedDelivery'] as const) await crowi.model(name).deleteMany({});
  });

  afterAll(() => {
    crowi.pluginRegistries = originalRegistries;
  });

  const api = (method: 'get' | 'post' | 'patch' | 'delete', path: string, token: string) => request(app)[method](`/api${path}`).set(authHeaders(token));
  const createFeed = async (visibility: 'private' | 'workspace' = 'workspace') => {
    const res = await api('post', '/feeds', owner.accessToken).send({ name: 'Notify', definition, visibility });
    expect(res.status).toBe(201);
    return res.body.feed.id as string;
  };
  const patchSlack = (id: string, body: object, token = owner.accessToken) => api('patch', `/feeds/${id}/notify/slack`, token).send(body);
  const row = (id: string) =>
    crowi
      .model('FeedNotification')
      .findOne({ feed: new Types.ObjectId(id) })
      .lean();
  const enable = async (id: string) => expect((await patchSlack(id, { enabled: true, channel, timeZone: 'Asia/Tokyo' })).status).toBe(200);

  it('answers 401 without a token on every route', async () => {
    const path = '/api/feeds/507f1f77bcf86cd799439011/notify';
    const responses = await Promise.all([
      request(app).get(path),
      request(app).patch(`${path}/slack`).send({}),
      request(app).patch(`${path}/crowi`).send({ enabled: true }),
      request(app).post(`${path}/slack/test`),
      request(app).post(`${path}/slack/resume`),
    ]);
    expect(responses.map((res) => res.status)).toEqual(Array(5).fill(401));
  });

  it('answers defaults without creating a row, with state for the owner only', async () => {
    const id = await createFeed();
    const own = await api('get', `/feeds/${id}/notify`, owner.accessToken);
    expect(own.status).toBe(200);
    expect(FeedNotificationSettingsResponseSchema.safeParse(own.body).success).toBe(true);
    expect(own.body).toMatchObject({
      canEdit: true,
      messageLocale: 'ja',
      owner: { name: 'Notify Owner' },
      slack: {
        available: true,
        enabled: false,
        channel: null,
        timing: 'daily',
        timeOfDay: '09:00',
        timeZone: 'UTC',
        content: 'title_and_excerpt',
        pageScope: 'everyone',
      },
      slackState: { paused: false, consecutiveFailures: 0, lastSentAt: null },
      crowi: { enabled: false },
    });
    const theirs = await api('get', `/feeds/${id}/notify`, other.accessToken);
    expect(theirs.body).toMatchObject({ canEdit: false, messageLocale: 'ja' });
    expect(theirs.body).not.toHaveProperty('slackState');
    expect(await crowi.model('FeedNotification').countDocuments({})).toBe(0);

    const hidden = await createFeed('private');
    const res = await api('get', `/feeds/${hidden}/notify`, other.accessToken);
    expect([res.status, res.body]).toEqual([404, NOT_FOUND]);
  });

  it('lets only the owner change Slack, and each reader their own Crowi switch', async () => {
    const id = await createFeed();
    const forbidden = await patchSlack(id, { content: 'title_only' }, other.accessToken);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');
    expect((await api('post', `/feeds/${id}/notify/slack/resume`, other.accessToken)).status).toBe(403);

    expect((await api('patch', `/feeds/${id}/notify/crowi`, other.accessToken).send({ enabled: true })).body).toEqual({ enabled: true });
    const prefs = await crowi.model('FeedNotificationPref').find({}).lean();
    expect(prefs.map((p) => String(p.user))).toEqual([String(other.user._id)]);
    expect((await api('get', `/feeds/${id}/notify`, owner.accessToken)).body.crowi).toEqual({ enabled: false });
  });

  it('keys 400s by the top-level body key', async () => {
    const id = await createFeed();
    const cases: [object, string][] = [
      [{ timeOfDay: '25:00' }, 'timeOfDay'],
      [{ timeZone: 'Mars/Olympus' }, 'timeZone'],
      [{ channel: { id: 'x' } }, 'channel'],
      [{ channel: { id: 'C0123456', name: 'daily' } }, 'channel'],
      [{ enabled: true }, 'channel'],
    ];
    for (const [body, key] of cases) {
      const res = await patchSlack(id, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(Object.keys(res.body.error.details.fieldErrors)).toEqual([key]);
    }
    expect((await patchSlack(id, { nope: 1 })).status).toBe(400);
  });

  it('stamps the schedule floor on schedule changes and resume, not on a channel change, and resets on off', async () => {
    const id = await createFeed();
    await enable(id);
    const enabled = await row(id);
    expect(enabled).toMatchObject({ enabled: true, cursorId: null });
    // Enabling with a time zone is itself a schedule change.
    await crowi.model('FeedNotification').updateOne({ feed: enabled?.feed }, { $set: { scheduleChangedAt: null } });
    await patchSlack(id, { channel: { id: 'C9999999' } });
    expect((await row(id))?.scheduleChangedAt).toBeNull();
    for (const change of [{ timeOfDay: '18:00' }, { timing: 'weekly' }, { timeZone: 'UTC' }]) {
      const before = Date.now();
      await patchSlack(id, change);
      expect((await row(id))?.scheduleChangedAt?.getTime()).toBeGreaterThanOrEqual(before);
    }
    await crowi
      .model('FeedNotification')
      .updateOne({ feed: enabled?.feed }, { $set: { paused: { reason: 'failed', at: new Date() }, consecutiveFailures: 3, scheduleChangedAt: null } });
    const before = Date.now();
    const resumed = await api('post', `/feeds/${id}/notify/slack/resume`, owner.accessToken);
    expect(resumed.body.slackState).toMatchObject({ paused: false, consecutiveFailures: 0 });
    expect((await row(id))?.scheduleChangedAt?.getTime()).toBeGreaterThanOrEqual(before);

    await crowi.model('FeedNotification').updateOne({ feed: enabled?.feed }, { $set: { cursorId: new Types.ObjectId(), consecutiveFailures: 2 } });
    await patchSlack(id, { enabled: false });
    expect(await row(id)).toMatchObject({ enabled: false, enabledAt: null, cursorId: null, consecutiveFailures: 0, scheduleChangedAt: null });
    await enable(id);
    expect((await row(id))?.enabledAt?.getTime()).toBeGreaterThan((enabled?.enabledAt as Date).getTime());
  });

  it('clears the backoff and the permanent count on a channel change, not on a content change', async () => {
    const id = await createFeed();
    await enable(id);
    const retryNotBefore = new Date('2030-01-01T00:00:00Z');
    await crowi.model('FeedNotification').updateOne({ feed: new Types.ObjectId(id) }, { $set: { retryNotBefore, consecutivePermanentFailures: 2 } });

    await patchSlack(id, { content: 'title_only' });
    expect(await row(id)).toMatchObject({ retryNotBefore, consecutivePermanentFailures: 2 });
    await patchSlack(id, { channel: { id: 'C9999999' } });
    expect(await row(id)).toMatchObject({ retryNotBefore: null, consecutivePermanentFailures: 0 });
  });

  it('shows the owner why and since when delivery has been failing', async () => {
    const id = await createFeed();
    await enable(id);
    const at = new Date('2026-03-11T05:00:00.000Z');
    await crowi
      .model('FeedNotification')
      .updateOne(
        { feed: new Types.ObjectId(id) },
        { $set: { paused: { reason: 'failed', at }, consecutiveFailures: 3, lastFailure: { at, code: 'channel-unavailable' }, lastSentAt: at } },
      );

    const res = await api('get', `/feeds/${id}/notify`, owner.accessToken);
    expect(res.body.slackState).toEqual({
      paused: true,
      pausedAt: at.toISOString(),
      pauseReason: 'failed',
      consecutiveFailures: 3,
      lastFailureAt: at.toISOString(),
      lastFailureCode: 'channel-unavailable',
      lastSentAt: at.toISOString(),
    });
  });

  it('sends a test message once a minute without moving the delivery', async () => {
    const id = await createFeed();
    const test = (token = owner.accessToken) => api('post', `/feeds/${id}/notify/slack/test`, token);
    const clearCooldown = () => crowi.model('FeedNotification').updateOne({ feed: new Types.ObjectId(id) }, { $set: { lastTestAt: null } });

    const readState = () => Promise.all([crowi.model('PageRead').countDocuments({}), crowi.model('PageReadBaseline').countDocuments({})]);
    const before = await readState();
    expect((await test(other.accessToken)).status).toBe(403);
    const noChannel = await test();
    expect([noChannel.status, Object.keys(noChannel.body.error.details.fieldErrors)]).toEqual([400, ['channel']]);
    await patchSlack(id, { channel });

    const ok = await test();
    expect([ok.status, ok.body]).toEqual([200, { ok: true }]);
    expect(sent[0]).toMatchObject({ test: true, locale: 'ja', slotKey: 'test', destination, totalItems: 1 });
    expect(sent[0].items[0]).toMatchObject({ path: '/feed-notify/one', title: 'one', author: 'Notify Owner', excerpt: 'An opening sentence.' });
    const limited = await test();
    expect(limited.status).toBe(429);
    expect(limited.body.error.details.retryAfterSeconds).toBeGreaterThan(0);

    await clearCooldown();
    reply = { ok: false, code: 'channel-unavailable', retryable: false };
    const failed = await test();
    expect(failed.status).toBe(502);
    expect(failed.body.error).toMatchObject({ code: 'FEED_DIGEST_SEND_FAILED', details: { reason: 'channel-unavailable', retryable: false } });
    await clearCooldown();
    installDriver(false);
    expect((await test()).status).toBe(503);

    expect(await row(id)).toMatchObject({ cursorId: null, consecutiveFailures: 0, paused: null });
    expect(await crowi.model('FeedDelivery').countDocuments({})).toBe(0);
    expect(await readState()).toEqual(before);
    expect(directory.inspectChannel).not.toHaveBeenCalled();
  });

  it('stores the name and visibility it reads from Slack, asking only when the channel changes or the feed is turned on', async () => {
    const id = await createFeed();
    expect((await patchSlack(id, { channel })).status).toBe(200);
    expect((await row(id))?.channel).toEqual({ id: channel.id, name: 'daily', isPrivate: false });
    expect(resolveChannel).toHaveBeenCalledTimes(1);

    for (const change of [{ channel }, { timeOfDay: '18:00' }, { content: 'title_only' }, { pageScope: 'owner_readable' }]) {
      expect((await patchSlack(id, change)).status).toBe(200);
    }
    expect(resolveChannel).toHaveBeenCalledTimes(1);

    // Turning it on asks again although the channel is stored as public.
    SLACK[channel.id] = { name: 'daily', isPrivate: true };
    try {
      expect((await patchSlack(id, { enabled: true })).status).toBe(200);
      expect(resolveChannel).toHaveBeenCalledTimes(2);
      expect((await row(id))?.channel).toEqual({ id: channel.id, name: 'daily', isPrivate: true });
    } finally {
      SLACK[channel.id] = { name: 'daily', isPrivate: false };
    }
  });

  it('takes a confirmed address to Slack, never an unconfirmed one', async () => {
    const id = await createFeed();
    const User = crowi.model('User');
    await patchSlack(id, { channel });
    expect(resolveChannel).toHaveBeenLastCalledWith({ id: channel.id, viewerEmail: null });
    await User.updateOne({ _id: owner.user._id }, { $set: { emailConfirmedAt: new Date() } });
    try {
      await patchSlack(id, { channel: { id: 'C9999999' } });
      expect(resolveChannel).toHaveBeenLastCalledWith({ id: 'C9999999', viewerEmail: 'feed-notify-owner@example.com' });
    } finally {
      await User.updateOne({ _id: owner.user._id }, { $set: { emailConfirmedAt: null } });
    }
  });

  it('refuses a channel that cannot be chosen, and a channel Slack cannot be asked about, without saving', async () => {
    const id = await createFeed();
    await patchSlack(id, { channel });
    const before = await row(id);
    const refused = { error: { code: 'VALIDATION_ERROR', details: { fieldErrors: { channel: ['This channel cannot be chosen.'] } } } };
    // Unknown, or one the plugin refuses for any reason: one answer for all.
    for (const unknown of ['C0000000', 'G7777777']) {
      const res = await patchSlack(id, { channel: { id: unknown } });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject(refused);
    }
    const unavailable = { error: { code: 'SERVICE_UNAVAILABLE' } };
    for (const code of ['not-configured', 'transient', 'rate-limited', 'unsupported'] as const) {
      resolveFailure = code;
      const res = await patchSlack(id, { channel: { id: 'C9999999' } });
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject(unavailable);
    }
    installDriver(true, false);
    const res = await patchSlack(id, { channel: { id: 'C9999999' } });
    expect([res.status, res.body.error.code]).toEqual([503, 'SERVICE_UNAVAILABLE']);
    // Nothing needs asking here, so no directory is needed.
    expect((await patchSlack(id, { content: 'title_only' })).status).toBe(200);
    expect((await row(id))?.channel).toEqual(before?.channel);
  });

  // AC-14: to an app without the private-channel scopes, a private channel does not exist.
  it('saves and sends to a public channel without the private scopes, and refuses a private id like an unknown one', async () => {
    const id = await createFeed();
    resolveChannel.mockImplementation(async ({ id: channelId }) =>
      channelId === channel.id
        ? { ok: true, channel: { id: channelId, name: 'daily', isMember: true, isPrivate: false } }
        : { ok: false, code: 'not-selectable' },
    );
    jest.mocked(directory.inspectChannel).mockResolvedValue({ ok: false, code: 'unsupported' });
    try {
      expect((await patchSlack(id, { enabled: true, channel })).status).toBe(200);
      expect((await api('post', `/feeds/${id}/notify/slack/test`, owner.accessToken)).body).toEqual({ ok: true });
      expect(sent[0]).toMatchObject({ destination });

      const unknown = await patchSlack(id, { channel: { id: 'C0000000' } });
      const hidden = await patchSlack(id, { channel: { id: 'G0000001' } });
      expect([hidden.status, hidden.body]).toEqual([400, unknown.body]);
      expect((await row(id))?.channel).toMatchObject({ id: channel.id });
    } finally {
      resolveChannel.mockImplementation(resolveFromSlack);
      jest.mocked(directory.inspectChannel).mockResolvedValue({ ok: false, code: 'transient' });
    }
  });

  it('shows a private channel to the owner only', async () => {
    const id = await createFeed();
    expect((await patchSlack(id, { enabled: true, channel: { id: 'G0000001' } })).status).toBe(200);

    const own = await api('get', `/feeds/${id}/notify`, owner.accessToken);
    expect(own.body.slack.channel).toEqual({ id: 'G0000001', name: 'dev-leads', isPrivate: true });
    const theirs = await api('get', `/feeds/${id}/notify`, other.accessToken);
    expect(theirs.body.slack.channel).toEqual({ id: null, name: null, isPrivate: true });
    expect(FeedNotificationSettingsResponseSchema.safeParse(theirs.body).success).toBe(true);
    for (const path of [`/feeds/${id}/notify`, `/feeds/${id}`, '/feeds']) {
      const text = JSON.stringify((await api('get', path, other.accessToken)).body);
      expect(text).not.toContain('dev-leads');
      expect(text).not.toContain('G0000001');
    }
    expect((await api('get', `/feeds/${id}`, other.accessToken)).body.feed.slack).toMatchObject({ channelName: null, channelPrivate: true });
    expect((await api('get', `/feeds/${id}`, owner.accessToken)).body.feed.slack).toMatchObject({ channelName: 'dev-leads', channelPrivate: true });

    // A row from before `isPrivate` reads as public.
    await crowi.model('FeedNotification').updateOne({ feed: new Types.ObjectId(id) }, { $unset: { 'channel.isPrivate': '' } });
    const legacy = await api('get', `/feeds/${id}/notify`, other.accessToken);
    expect(legacy.body.slack.channel).toEqual({ id: 'G0000001', name: 'dev-leads', isPrivate: false });
  });

  it('requires pages:read to change what is sent', async () => {
    const id = await createFeed();
    const token = (scopes: string[]) => createJwtUtil(crowi).signOauthAccessToken({ user: owner.user, scopes: scopes as never, clientId: 'crowi-cli' });
    const read = token(['feeds:read']);
    const write = token(['feeds:write']);
    const full = token(['feeds:write', 'pages:read']);

    expect((await api('get', `/feeds/${id}/notify`, read)).status).toBe(200);
    expect((await api('patch', `/feeds/${id}/notify/crowi`, read).send({ enabled: true })).status).toBe(200);
    expect((await patchSlack(id, {}, read)).status).toBe(403);
    for (const [method, path] of [
      ['patch', 'slack'],
      ['post', 'slack/test'],
      ['post', 'slack/resume'],
    ] as const) {
      const res = await api(method, `/feeds/${id}/notify/${path}`, write).send({});
      expect([res.status, res.body.error.details]).toEqual([403, { requiredScope: 'pages:read' }]);
    }
    expect((await patchSlack(id, {}, full)).status).toBe(200);

    expect((await api('patch', `/feeds/${id}`, write).send({ name: 'off' })).status).toBe(200);
    await enable(id);
    const refused = await api('patch', `/feeds/${id}`, write).send({ name: 'on' });
    expect([refused.status, refused.body.error.details]).toEqual([403, { requiredScope: 'pages:read' }]);
    expect((await api('patch', `/feeds/${id}`, full).send({ name: 'on' })).status).toBe(200);
    // Someone else learns nothing from the scope gate.
    const foreign = createJwtUtil(crowi).signOauthAccessToken({ user: other.user, scopes: ['feeds:write'] as never, clientId: 'crowi-cli' });
    expect((await api('patch', `/feeds/${id}`, foreign).send({ name: 'x' })).body.error.code).toBe('FORBIDDEN');
  });

  it('does not tell a shared reader that Slack is on through the scope it would ask for', async () => {
    const role = await makeRole(crowi, 'feed-notify-readers');
    const roleName = (await collectionOf('roles').findOne({ _id: role }))?.displayName as string;
    await joinRole(crowi, role, owner.user._id);
    const reader = await createTestUser({ name: 'Notify Member', username: 'feedNotifyMember', email: 'feed-notify-member@example.com' });
    await joinRole(crowi, role, reader.user._id);
    const writeOnly = (user: typeof other.user) => createJwtUtil(crowi).signOauthAccessToken({ user, scopes: ['feeds:write'], clientId: 'crowi-cli' });

    await asModelAuthority(async () => {
      const created = await api('post', '/feeds', owner.accessToken).send({
        name: 'Notify',
        definition,
        visibility: 'restricted',
        audience: { users: ['feedNotifyOther'], roles: [roleName] },
      });
      expect(created.status).toBe(201);
      await enable(created.body.feed.id);
      for (const user of [other.user, reader.user]) {
        const res = await api('patch', `/feeds/${created.body.feed.id}`, writeOnly(user)).send({ name: 'x' });
        expect([res.status, res.body.error.code]).toEqual([403, 'FORBIDDEN']);
      }
    });
  });

  it('removes the notification rows with the feed, and a failing cleanup does not fail the deletion', async () => {
    const admin = await createTestUser({ name: 'Notify Admin', username: 'feedNotifyAdmin', email: 'feed-notify-admin@example.com', admin: true });
    const counts = async () =>
      Promise.all((['FeedNotification', 'FeedNotificationPref', 'FeedDelivery'] as const).map((name) => crowi.model(name).countDocuments({})));
    const seed = async () => {
      const id = await createFeed();
      await enable(id);
      await api('patch', `/feeds/${id}/notify/crowi`, owner.accessToken).send({ enabled: true });
      await crowi.model('FeedDelivery').create({ feed: id, target: 'slack', slotKey: 'k', state: 'sent', runAt: new Date() });
      return id;
    };

    for (const [path, token] of [
      ['/feeds', owner.accessToken],
      ['/admin/feeds', admin.accessToken],
    ]) {
      const id = await seed();
      expect((await api('delete', `${path}/${id}`, token)).status).toBe(200);
      await crowi.drainSideEffects();
      expect(await counts()).toEqual([0, 0, 0]);
    }

    const id = await seed();
    const spy = jest.spyOn(crowi.model('FeedDelivery'), 'deleteMany').mockImplementation(() => {
      throw new Error('down');
    });
    expect((await api('delete', `/feeds/${id}`, owner.accessToken)).status).toBe(200);
    await crowi.drainSideEffects();
    spy.mockRestore();
  });
});
