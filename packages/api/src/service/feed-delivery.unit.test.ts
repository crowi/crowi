import type { FeedChannelDirectory, FeedDigest, FeedDigestDriver, FeedDigestSendResult } from '@crowi/plugin-api';

import type { FeedDeliveryRecord, FeedDeliveryRepository } from 'src/repository/feed-delivery-repository';
import type { FeedNotificationPrefRecord } from 'src/repository/feed-notification-pref-repository';
import type { FeedNotificationRecord, FeedNotificationRepository } from 'src/repository/feed-notification-repository';
import type { FeedRecord } from 'src/repository/feed-repository';
import type { PageListRowSource } from 'src/repository/page-repository';
import type { RevisionRenderSource } from 'src/repository/revision-repository';

import { RENDERER_PIPELINE_VERSION } from 'src/renderer/version';

import type { EvaluateFeedForDeliveryInput, FeedDeliveryEvaluation } from './feed';
import { createFeedDeliveryServices, FEED_DELIVERY_LEASE_MS, FEED_DELIVERY_MAX_FEEDS_PER_TICK } from './feed-delivery';
import { scheduleHashOf } from './feed-delivery-schedule';

const id = (n: number) => String(n).padStart(24, '0');
const OWNER = id(1);
const FEED = id(100);
const START = new Date('2026-03-11T05:00:00Z'); // Wednesday 14:00 in Tokyo
const minutes = (n: number) => n * 60_000;

const feed: FeedRecord = {
  id: FEED,
  ownerId: OWNER,
  name: 'Daily',
  description: null,
  visibility: 'private',
  sharedWith: { userIds: [], roleIds: [] },
  definition: { schemaVersion: 1, match: [], sort: { by: 'updatedAt', dir: 'desc' } } as never,
  createdAt: START,
  updatedAt: START,
  version: 0,
};

const row = (n: number, updatedAt = new Date(START.getTime() - minutes(100 - n))): PageListRowSource => ({
  id: id(200 + n),
  path: `/a/${n}`,
  creator: null,
  lastUpdateUser: null,
  updatedAt,
  revision: { id: id(300 + n) } as never,
});

const settingsRow = (extra: Partial<FeedNotificationRecord> = {}): FeedNotificationRecord => ({
  id: id(400),
  feedId: FEED,
  enabled: true,
  channel: { id: 'C0123456', name: 'daily', isPrivate: false },
  timing: 'on_update',
  timeOfDay: '09:00',
  timeZone: 'Asia/Tokyo',
  content: 'title_and_excerpt',
  pageScope: 'owner_readable',
  enabledAt: new Date('2026-03-01T00:00:00Z'),
  scheduleChangedAt: null,
  cursor: null,
  lastSentAt: null,
  paused: null,
  consecutiveFailures: 0,
  consecutivePermanentFailures: 0,
  retryNotBefore: null,
  lastFailure: null,
  lastTestAt: null,
  ...extra,
});

type Delivery = FeedDeliveryRecord & {
  state: string;
  runAt: Date;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  reason: string | null;
};

const okEvaluation = (rows: PageListRowSource[], extra: Partial<Extract<FeedDeliveryEvaluation, { kind: 'ok' }>> = {}): FeedDeliveryEvaluation => ({
  kind: 'ok',
  candidates: rows,
  totalItems: rows.length,
  truncated: false,
  ...(rows.length > 0 ? { newest: { updatedAt: rows[0].updatedAt as Date, id: rows[0].id } } : {}),
  hasRaw: rows.length > 0,
  ...extra,
});

const prefRow = (userId: string, extra: Partial<FeedNotificationPrefRecord> = {}): FeedNotificationPrefRecord => ({
  id: `pref-${userId}`,
  userId,
  feedId: FEED,
  enabled: true,
  enabledAt: new Date('2026-03-01T00:00:00Z'),
  cursor: null,
  lastNotifiedAt: null,
  ...extra,
});

type Bell = { id: string; userId: string; action: string; itemCount?: number; truncated?: boolean };

type SetupOptions = {
  settings?: FeedNotificationRecord;
  rows?: PageListRowSource[];
  ownerStatus?: number;
  driver?: boolean;
  directory?: FeedChannelDirectory;
  /** Read instead of the clock `advance` moves. */
  clock?: () => Date;
  /** Users with the Crowi notification on. */
  recipients?: readonly string[];
  inactive?: readonly string[];
  visibility?: FeedRecord['visibility'];
  sharedWith?: FeedRecord['sharedWith'];
  readViewerRoleIds?: (userId: string) => Promise<readonly string[]>;
};

const setup = (options: SetupOptions = {}) => {
  let now = START;
  let settings = options.settings ?? settingsRow();
  const deliveries: Delivery[] = [];
  const patch = (next: Partial<FeedNotificationRecord>) => {
    settings = { ...settings, ...next };
  };
  const settingsRepository = {
    findByFeed: jest.fn(async () => settings),
    findEnabled: jest.fn(async () => (settings.enabled && !settings.paused ? [settings] : [])),
    saveSettings: jest.fn(),
    advanceCursor: jest.fn(async ({ to }) => {
      patch({ cursor: to });
      return true;
    }),
    recordFailure: jest.fn(async ({ code, at, permanent, pauseAfter, retryNotBeforeFor }) => {
      const consecutiveFailures = settings.consecutiveFailures + 1;
      const consecutivePermanentFailures = settings.consecutivePermanentFailures + (permanent ? 1 : 0);
      const pausedNow = permanent && consecutivePermanentFailures >= pauseAfter && !settings.paused;
      patch({
        consecutiveFailures,
        consecutivePermanentFailures,
        lastFailure: { at, code },
        retryNotBefore: retryNotBeforeFor(consecutiveFailures),
        ...(pausedNow ? { paused: { reason: 'failed' as const, at } } : {}),
      });
      return { pausedNow };
    }),
    recordProblem: jest.fn(async ({ code, at }) => patch({ lastFailure: { at, code } })),
    clearFailure: jest.fn(async ({ sentAt }) =>
      patch({ consecutiveFailures: 0, consecutivePermanentFailures: 0, lastFailure: null, retryNotBefore: null, lastSentAt: sentAt }),
    ),
    claimTestSend: jest.fn(),
    resume: jest.fn(),
    removeByFeed: jest.fn(),
    findByFeeds: jest.fn(),
    updateChannelPrivacy: jest.fn(async ({ isPrivate, name }) => {
      const channel = settings.channel as NonNullable<FeedNotificationRecord['channel']>;
      patch({ channel: { ...channel, isPrivate, ...(name === undefined ? {} : { name }) } });
      return true;
    }),
  } satisfies Record<keyof FeedNotificationRepository, jest.Mock>;

  const claim = (found: Delivery | undefined, leaseOwner: string, at: Date) => {
    if (!found) return null;
    Object.assign(found, { state: 'claimed', leaseOwner, leaseExpiresAt: new Date(at.getTime() + FEED_DELIVERY_LEASE_MS), attempts: found.attempts + 1 });
    return { ...found };
  };
  const close = (input: { id: string; leaseOwner: string; attempts: number }, set: Partial<Delivery>) => {
    const found = deliveries.find((d) => d.id === input.id);
    if (!found || found.state !== 'claimed' || found.leaseOwner !== input.leaseOwner || found.attempts !== input.attempts) return false;
    Object.assign(found, set);
    return true;
  };
  const deliveryRepository: FeedDeliveryRepository = {
    ensurePending: async ({ feedId, target, slotKey, runAt }) => {
      const same = deliveries.filter((d) => d.feedId === feedId && d.target === target);
      if (same.some((d) => d.slotKey === slotKey || ['pending', 'claimed'].includes(d.state))) return;
      const base = { id: id(500 + deliveries.length), feedId, target, slotKey, attempts: 0 };
      deliveries.push({ ...base, state: 'pending', runAt, leaseOwner: null, leaseExpiresAt: null, reason: null });
    },
    claimNext: async ({ leaseOwner, now: at }) =>
      claim(
        deliveries.find((d) => d.state === 'pending' && d.runAt <= at) ??
          deliveries.find((d) => d.state === 'claimed' && (d.leaseExpiresAt as Date) < at && d.attempts < 3),
        leaseOwner,
        at,
      ),
    sweepExhausted: async ({ now: at }) => {
      const found = deliveries.filter((d) => d.state === 'claimed' && (d.leaseExpiresAt as Date) < at && d.attempts >= 3);
      for (const d of found) Object.assign(d, { state: 'failed', reason: 'attempts-exhausted' });
      return found;
    },
    markSent: jest.fn(async (input) => close(input, { state: 'sent' })),
    markSkipped: async (input) => close(input, { state: 'skipped', reason: input.reason }),
    markRetry: async (input) => close(input, { state: 'pending', runAt: input.runAt }),
    markFailed: async (input) => close(input, { state: 'failed', reason: input.reason }),
    removeByFeed: async () => {},
  };

  const sent: FeedDigest[] = [];
  let result: FeedDigestSendResult | Error = { ok: true };
  const driver: FeedDigestDriver = {
    sendDigest: jest.fn(async (digest) => {
      sent.push(digest);
      if (result instanceof Error) throw result;
      return result;
    }),
  };
  const evaluate = jest.fn(async (_input: EvaluateFeedForDeliveryInput) => okEvaluation(options.rows ?? [row(2), row(1)]));
  const feeds = {
    findById: jest.fn(
      async (): Promise<FeedRecord | null> => ({
        ...feed,
        visibility: options.visibility ?? feed.visibility,
        sharedWith: options.sharedWith ?? feed.sharedWith,
      }),
    ),
  };
  const prefs = new Map((options.recipients ?? []).map((userId) => [userId, prefRow(userId)]));
  const prefRepository = {
    listEnabledFeedIds: jest.fn(async () => (prefs.size > 0 ? [FEED] : [])),
    findEnabledByFeed: jest.fn(async () => [...prefs.values()]),
    advanceCursor: jest.fn(async ({ userId, from, to }) => {
      const current = prefs.get(userId) as FeedNotificationPrefRecord;
      if (current.cursor?.id !== from?.id) return false;
      prefs.set(userId, { ...current, cursor: to });
      return true;
    }),
    markNotified: jest.fn(async () => {}),
  };
  const bells: Bell[] = [];
  let bellCount = 0;
  const notifications = {
    createFeedDigest: jest.fn(async ({ userId, itemCount, truncated }) => {
      const bell = { id: `n${bellCount++}`, userId, action: 'FEED', itemCount, truncated };
      bells.push(bell);
      return bell.id;
    }),
    removeFeedDigest: jest.fn(async ({ id: bellId }) => {
      bells.splice(
        bells.findIndex((bell) => bell.id === bellId),
        1,
      );
    }),
    createFeedPaused: jest.fn(async ({ userId }) => {
      bells.push({ id: `n${bellCount++}`, userId, action: 'FEED_PAUSED' });
    }),
  };
  const isReadableByEveryone = jest.fn(async () => true);
  const revisions = { findRenderSources: jest.fn(async (_ids: readonly string[]): Promise<readonly RevisionRenderSource[]> => []) };
  const services = createFeedDeliveryServices({
    feeds,
    settings: settingsRepository,
    deliveries: deliveryRepository,
    prefs: prefRepository,
    notifications,
    users: {
      findByIds: jest.fn(async (ids: readonly string[]) =>
        ids.map((userId) => ({
          id: userId,
          username: userId,
          name: userId,
          status: userId === OWNER ? (options.ownerStatus ?? 2) : options.inactive?.includes(userId) ? 3 : 2,
        })),
      ),
    },
    revisions,
    readUserLang: async () => 'ja',
    baseUrl: () => 'https://wiki.example.com',
    evaluate,
    isReadableByEveryone,
    getSlackDriver: () => (options.driver === false ? null : driver),
    getSlackChannelDirectory: () => options.directory ?? null,
    roleReader: { readViewerRoleIds: options.readViewerRoleIds ?? (async () => []) },
    now: options.clock ?? (() => now),
    leaseOwner: 'me',
  });
  return {
    services,
    deliveries,
    sent,
    evaluate,
    feeds,
    isReadableByEveryone,
    revisions,
    deliveryRepository,
    settingsRepository,
    prefRepository,
    prefs,
    notifications,
    bells,
    driver,
    settings: () => settings,
    patch,
    reply: (next: FeedDigestSendResult | Error) => {
      result = next;
    },
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    tick: () => services.tick({ feedScanCursor: null }),
  };
};

const PERMANENT: FeedDigestSendResult = { ok: false, code: 'channel-unavailable', retryable: false };
const TRANSIENT: FeedDigestSendResult = { ok: false, code: 'transient', retryable: false };

describe('delivering a slot', () => {
  it('sends one digest for any number of missed times and moves the cursor', async () => {
    const s = setup({ settings: settingsRow({ timing: 'daily' }) });
    await s.tick();
    await s.tick();
    expect(s.deliveries).toHaveLength(1);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0].items.map((item) => item.path)).toEqual(['/a/2', '/a/1']);
    expect(s.sent[0].locale).toBe('ja');
    expect(s.settings().cursor).toEqual({ updatedAt: row(2).updatedAt, id: row(2).id });
    expect(s.evaluate.mock.calls[0][0]).toMatchObject({ actorId: OWNER, limit: 50, maxScanRows: 500 });
    expect(s.evaluate.mock.calls[0][0].since?.updatedAt).toEqual(s.settings().enabledAt);
    expect(s.evaluate.mock.calls[0][0]).not.toHaveProperty('accept');
  });

  it('asks for the pages everyone may read in the default scope', async () => {
    const s = setup({ settings: settingsRow({ pageScope: 'everyone' }) });
    await s.tick();
    expect(s.evaluate.mock.calls[0][0].accept).toBe(s.isReadableByEveryone);
  });

  it('closes a slot with nothing new without calling the driver', async () => {
    const s = setup({ rows: [] });
    await s.tick();
    expect(s.deliveries[0]).toMatchObject({ state: 'skipped', reason: 'no-new-pages' });
    expect(s.driver.sendDigest).not.toHaveBeenCalled();
    expect(s.settingsRepository.advanceCursor).not.toHaveBeenCalled();
  });

  it('moves the cursor past pages that were all filtered out', async () => {
    const s = setup();
    s.evaluate.mockResolvedValueOnce(okEvaluation([], { hasRaw: true, newest: { updatedAt: START, id: id(9) } }));
    await s.tick();
    expect(s.deliveries[0]).toMatchObject({ state: 'skipped', reason: 'page-scope-filtered' });
    expect(s.settings().cursor).toEqual({ updatedAt: START, id: id(9) });
    expect(s.driver.sendDigest).not.toHaveBeenCalled();
  });

  it('carries the total and truncation beyond the ten listed', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => row(50 - i));
    const s = setup({ rows });
    s.evaluate.mockResolvedValueOnce(okEvaluation(rows, { truncated: true }));
    await s.tick();
    expect(s.sent[0].items).toHaveLength(10);
    expect(s.sent[0]).toMatchObject({ totalItems: 50, truncated: true });
  });

  it('carries the excerpt of the listed revisions, and none where there is nothing to show', async () => {
    const s = setup();
    s.revisions.findRenderSources.mockResolvedValueOnce([
      {
        id: row(2).revision?.id as string,
        contentType: 'markdown',
        rendererVersion: RENDERER_PIPELINE_VERSION,
        renderedAst: { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: 'Opening.' }] }] },
      },
      { id: row(1).revision?.id as string, contentType: 'artifact', rendererVersion: RENDERER_PIPELINE_VERSION },
    ]);
    await s.tick();
    expect(s.sent[0].items.map((item) => item.excerpt)).toEqual(['Opening.', null]);
  });

  it('reads no revision for a title-only digest', async () => {
    const s = setup({ settings: settingsRow({ content: 'title_only' }) });
    await s.tick();
    expect(s.sent[0].items.map((item) => item.excerpt)).toEqual([null, null]);
    expect(s.revisions.findRenderSources).not.toHaveBeenCalled();
  });

  it('continues a settings scan that filled a page on the next tick', async () => {
    const s = setup();
    const many = Array.from({ length: FEED_DELIVERY_MAX_FEEDS_PER_TICK }, (_, i) => settingsRow({ id: id(1000 + i), feedId: id(2000 + i) }));
    const last = settingsRow({ id: id(1999), feedId: id(2999) });
    s.settingsRepository.findEnabled.mockResolvedValueOnce(many).mockResolvedValueOnce([last]);
    const ensurePending = jest.spyOn(s.deliveryRepository, 'ensurePending');
    // Only the scan is under test: nothing is claimed.
    jest.spyOn(s.deliveryRepository, 'claimNext').mockResolvedValue(null);

    const first = await s.tick();
    expect(first.feedScanCursor).toBe(many[many.length - 1].id);
    const second = await s.services.tick(first);
    expect(s.settingsRepository.findEnabled).toHaveBeenLastCalledWith({ afterId: first.feedScanCursor, limit: FEED_DELIVERY_MAX_FEEDS_PER_TICK });
    expect(ensurePending).toHaveBeenLastCalledWith(expect.objectContaining({ feedId: last.feedId }));
    expect(second.feedScanCursor).toBeNull();
  });

  it('does not move the cursor when the lease was lost before recording', async () => {
    const s = setup();
    (s.deliveryRepository.markSent as jest.Mock).mockResolvedValueOnce(false);
    await s.tick();
    expect(s.sent).toHaveLength(1);
    expect(s.settingsRepository.advanceCursor).not.toHaveBeenCalled();
  });

  it.each([
    ['feed-missing', (s: ReturnType<typeof setup>) => s.feeds.findById.mockResolvedValue(null)],
    ['disabled', (s: ReturnType<typeof setup>) => s.patch({ enabled: false })],
    ['paused', (s: ReturnType<typeof setup>) => s.patch({ paused: { reason: 'failed', at: START } })],
    ['schedule-changed', (s: ReturnType<typeof setup>) => s.patch({ timeOfDay: '10:00' })],
    ['schedule-changed', (s: ReturnType<typeof setup>) => s.patch({ scheduleChangedAt: new Date(START.getTime() + 1) })],
  ])('skips a leftover row as %s', async (reason, change) => {
    const s = setup();
    await s.deliveryRepository.ensurePending({
      feedId: FEED,
      target: 'slack',
      slotKey: `on_update:${START.getTime() / minutes(5)}:${scheduleHashOf(s.settings())}`,
      runAt: START,
    });
    change(s);
    s.settingsRepository.findEnabled.mockResolvedValue([]);
    await s.tick();
    expect(s.deliveries[0]).toMatchObject({ state: 'skipped', reason });
    expect(s.driver.sendDigest).not.toHaveBeenCalled();
  });

  it('sends an on_update row claimed after its window', async () => {
    const s = setup();
    await s.deliveryRepository.ensurePending({
      feedId: FEED,
      target: 'slack',
      slotKey: `on_update:${START.getTime() / minutes(5)}:${scheduleHashOf(s.settings())}`,
      runAt: START,
    });
    s.advance(minutes(12));
    s.settingsRepository.findEnabled.mockResolvedValue([]);
    await s.tick();
    expect(s.sent).toHaveLength(1);
  });

  it.each([
    ['owner-inactive', { ownerStatus: 3 }],
    ['driver-unavailable', { driver: false }],
  ])('skips as %s', async (reason, options) => {
    const s = setup(options);
    await s.tick();
    expect(s.deliveries[0]).toMatchObject({ state: 'skipped', reason });
    expect(s.settingsRepository.advanceCursor).not.toHaveBeenCalled();
  });
});

describe('failures', () => {
  it('retries a retryable failure a minute later, even across a window, then fails', async () => {
    const s = setup();
    s.reply({ ok: false, code: 'rate-limited', retryable: true });
    s.advance(minutes(4) + 30_000);
    await s.tick();
    expect(s.deliveries[0]).toMatchObject({ state: 'pending', attempts: 1 });
    s.advance(minutes(1));
    await s.tick();
    expect(s.sent).toHaveLength(2);
    s.advance(minutes(1));
    await s.tick();
    expect(s.deliveries[0]).toMatchObject({ state: 'failed', reason: 'send-failed', attempts: 3 });
    expect(s.settings().consecutiveFailures).toBe(1);
  });

  it('records a throwing evaluation instead of leaving the row claimed', async () => {
    const s = setup();
    s.evaluate.mockRejectedValueOnce(new Error('boom'));
    await s.tick();
    expect(s.deliveries[0]).toMatchObject({ state: 'pending', attempts: 1 });
  });

  it('pauses after three permanent failures and stops making rows', async () => {
    const s = setup();
    s.reply(PERMANENT);
    for (let i = 0; i < 5; i++) {
      await s.tick();
      s.advance(minutes(61));
    }
    expect(s.settings().paused).toMatchObject({ reason: 'failed' });
    expect(s.sent).toHaveLength(3);
    expect(s.deliveries).toHaveLength(3);
  });

  it('never pauses on transient ones, spaces them out up to an hour and resets on success', async () => {
    const s = setup();
    s.reply(TRANSIENT);
    const gaps: number[] = [];
    for (let i = 0; i < 10; i++) {
      await s.tick();
      const { retryNotBefore, lastFailure } = s.settings();
      gaps.push(((retryNotBefore as Date).getTime() - (lastFailure?.at as Date).getTime()) / minutes(1));
      s.advance(minutes(5));
      const rows = s.deliveries.length;
      if (i > 0) await s.tick();
      expect(s.deliveries).toHaveLength(rows);
      s.advance(minutes(60));
    }
    expect(gaps).toEqual([5, 10, 20, 40, 60, 60, 60, 60, 60, 60]);
    expect(s.settings()).toMatchObject({ paused: null, consecutiveFailures: 10, lastFailure: { code: 'transient' }, cursor: null });
    s.reply({ ok: true });
    await s.tick();
    expect(s.settings()).toMatchObject({ consecutiveFailures: 0, lastFailure: null, retryNotBefore: null });
    expect(s.sent.at(-1)?.items).toHaveLength(2);
  });

  it('counts an exhausted lease without ever pausing', async () => {
    const s = setup();
    for (let i = 0; i < 4; i++) {
      await s.deliveryRepository.ensurePending({ feedId: FEED, target: 'slack', slotKey: `k${i}`, runAt: START });
      Object.assign(s.deliveries[i], { state: 'claimed', attempts: 3, leaseExpiresAt: new Date(0) });
      s.settingsRepository.findEnabled.mockResolvedValue([]);
      await s.tick();
    }
    expect(s.settings()).toMatchObject({ consecutiveFailures: 4, consecutivePermanentFailures: 0, paused: null });
    expect(s.settings().lastFailure?.code).toBe('attempts-exhausted');
  });

  it.each([
    ['unsupported', 'unsupported', 1],
    ['not-configured', 'not-configured', 1],
    ['rebuild-required', 'transient', 0],
  ] as const)('fails a degraded %s search at once', async (reason, code, permanent) => {
    const s = setup();
    s.evaluate.mockResolvedValueOnce({ kind: 'degraded', clauses: ['match.0'], reason });
    await s.tick();
    expect(s.deliveries[0]).toMatchObject({ state: 'failed', reason: 'evaluation-unavailable' });
    expect(s.settings()).toMatchObject({ lastFailure: { code }, consecutivePermanentFailures: permanent });
  });

  it('shows a broken definition to the owner without counting a failure', async () => {
    const s = setup();
    s.evaluate.mockResolvedValueOnce({ kind: 'validation-error', details: { fieldErrors: {}, formErrors: [] } });
    await s.tick();
    expect(s.deliveries[0]).toMatchObject({ state: 'skipped', reason: 'definition-invalid' });
    expect(s.settings()).toMatchObject({ lastFailure: { code: 'definition-invalid' }, consecutiveFailures: 0 });
  });
});

describe('the clock', () => {
  it('leases each claim from the time it is made, not from the start of the tick', async () => {
    const s = setup();
    for (let i = 0; i < 4; i++) {
      await s.deliveryRepository.ensurePending({ feedId: id(600 + i), target: 'slack', slotKey: `k${i}:${scheduleHashOf(s.settings())}`, runAt: START });
    }
    s.settingsRepository.findEnabled.mockResolvedValue([]);
    s.patch({ timing: 'daily' });
    const leases: number[] = [];
    const claimNext = s.deliveryRepository.claimNext;
    (s.deliveryRepository as { claimNext: typeof claimNext }).claimNext = async (input) => {
      const found = await claimNext(input);
      if (found) leases.push((s.deliveries.find((d) => d.id === found.id)?.leaseExpiresAt as Date).getTime() - input.now.getTime());
      s.advance(minutes(1));
      return found;
    };
    await s.tick();
    expect(leases).toEqual(Array(4).fill(FEED_DELIVERY_LEASE_MS));
    expect((s.deliveries[3].leaseExpiresAt as Date).getTime()).toBe(START.getTime() + minutes(3) + FEED_DELIVERY_LEASE_MS);
  });
});

describe('notifying the recipients of a feed', () => {
  const ALICE = id(2);
  const BOB = id(3);
  const off = settingsRow({ enabled: false });
  const crowi = (options: SetupOptions) => setup({ settings: off, visibility: 'workspace', ...options });

  it('makes one row per feed and window and one notification per recipient', async () => {
    const s = crowi({ recipients: [ALICE, BOB] });
    await s.tick();
    await s.tick();
    expect(s.deliveries).toHaveLength(1);
    expect(s.deliveries[0]).toMatchObject({ target: 'crowi', slotKey: `crowi:on-update:${START.getTime() / minutes(5)}`, state: 'sent' });
    expect(s.bells.map((bell) => [bell.userId, bell.itemCount])).toEqual([
      [ALICE, 2],
      [BOB, 2],
    ]);
    expect(s.prefs.get(ALICE)?.cursor).toEqual({ updatedAt: row(2).updatedAt, id: row(2).id });
    expect(s.evaluate.mock.calls.map(([input]) => [input.actorId, input.excludeLastUpdateUser])).toEqual([
      [ALICE, ALICE],
      [BOB, BOB],
    ]);
  });

  it('skips inactive recipients and, for a private feed, everyone but its owner', async () => {
    const inactive = crowi({ recipients: [ALICE, BOB], inactive: [ALICE] });
    await inactive.tick();
    expect(inactive.bells.map((bell) => bell.userId)).toEqual([BOB]);

    const hidden = crowi({ recipients: [OWNER, ALICE], visibility: 'private' });
    await hidden.tick();
    expect(hidden.bells.map((bell) => bell.userId)).toEqual([OWNER]);
    expect(hidden.evaluate).toHaveBeenCalledTimes(1);
  });

  const ROLE = id(700);
  const restricted = { visibility: 'restricted', sharedWith: { userIds: [], roleIds: [ROLE] } } as const;

  it('skips a recipient who left the audience, keeps their setting and reaches them again once back', async () => {
    let member = false;
    const s = crowi({ ...restricted, recipients: [ALICE], readViewerRoleIds: async () => (member ? [ROLE] : []) });
    await s.tick();
    expect(s.bells).toHaveLength(0);
    expect(s.prefs.get(ALICE)).toMatchObject({ enabled: true, cursor: null });

    member = true;
    s.advance(minutes(5));
    await s.tick();
    expect(s.bells.map((bell) => bell.userId)).toEqual([ALICE]);
  });

  it('skips only the recipient whose Roles cannot be read, and reaches them on the next run', async () => {
    let broken = true;
    const s = crowi({
      ...restricted,
      recipients: [ALICE, BOB],
      readViewerRoleIds: async (userId) => {
        if (userId === ALICE && broken) throw new Error('boom');
        return [ROLE];
      },
    });
    await s.tick();
    expect(s.bells.map((bell) => bell.userId)).toEqual([BOB]);
    expect(s.prefs.get(ALICE)?.cursor).toBeNull();

    broken = false;
    s.advance(minutes(5));
    await s.tick();
    expect(s.bells.map((bell) => bell.userId)).toContain(ALICE);
  });

  it('carries on past a recipient whose evaluation fails', async () => {
    const s = crowi({ recipients: [ALICE, BOB] });
    s.evaluate.mockRejectedValueOnce(new Error('boom'));
    await s.tick();
    expect(s.bells.map((bell) => bell.userId)).toEqual([BOB]);
    expect(s.deliveries[0]).toMatchObject({ state: 'sent' });
    expect(s.prefs.get(ALICE)?.cursor).toBeNull();
  });

  it('says nothing and keeps the cursor when nobody else updated anything', async () => {
    const s = crowi({ recipients: [ALICE], rows: [] });
    await s.tick();
    expect(s.bells).toHaveLength(0);
    expect(s.prefRepository.advanceCursor).not.toHaveBeenCalled();
  });

  it('takes its notification back when the cursor had already moved', async () => {
    const s = crowi({ recipients: [ALICE] });
    s.prefRepository.advanceCursor.mockResolvedValueOnce(false);
    await s.tick();
    expect(s.notifications.removeFeedDigest).toHaveBeenCalledWith({ id: 'n0', userId: ALICE });
    expect(s.bells).toHaveLength(0);
  });

  it('keeps a delivered notification when the lease was lost', async () => {
    const s = crowi({ recipients: [ALICE] });
    (s.deliveryRepository.markSent as jest.Mock).mockResolvedValueOnce(false);
    await s.tick();
    expect(s.bells).toHaveLength(1);
    expect(s.prefs.get(ALICE)?.cursor).not.toBeNull();
  });

  it('gives one notification when two runs of the same row deliver at once', async () => {
    const s = crowi({ recipients: [ALICE] });
    let second: Promise<unknown> | undefined;
    s.notifications.createFeedDigest.mockImplementationOnce(async ({ userId }) => {
      s.advance(FEED_DELIVERY_LEASE_MS + 1);
      second = s.tick();
      await second;
      s.bells.push({ id: 'first', userId, action: 'FEED' });
      return 'first';
    });
    await s.tick();
    expect(second).toBeDefined();
    expect(s.bells).toHaveLength(1);
    expect(s.bells[0].id).not.toBe('first');
  });
});

describe('telling the owner that Slack delivery paused', () => {
  const failThrice = async (s: ReturnType<typeof setup>, result: FeedDigestSendResult) => {
    s.reply(result);
    for (let i = 0; i < 5; i++) {
      await s.tick();
      s.advance(minutes(61));
    }
  };

  it('notifies the owner once per pause, and not for transient failures', async () => {
    const transient = setup();
    await failThrice(transient, TRANSIENT);
    expect(transient.notifications.createFeedPaused).not.toHaveBeenCalled();

    const s = setup();
    await failThrice(s, PERMANENT);
    expect(s.notifications.createFeedPaused).toHaveBeenCalledTimes(1);
    expect(s.notifications.createFeedPaused).toHaveBeenCalledWith(expect.objectContaining({ userId: OWNER, feedId: FEED }));
  });

  it('keeps the pause when the notification cannot be written', async () => {
    const s = setup();
    s.notifications.createFeedPaused.mockRejectedValueOnce(new Error('boom'));
    await failThrice(s, PERMANENT);
    expect(s.settings().paused).toMatchObject({ reason: 'failed' });
    expect(s.deliveries[2]).toMatchObject({ state: 'failed' });
  });
});

describe('checking the channel before a send', () => {
  const channel = { id: 'C0123456', name: 'daily', isPrivate: false };
  const live = (isPrivate: boolean, name = 'now') => ({ ok: true as const, channel: { id: channel.id, name, isMember: true, isPrivate } });
  const directoryOf = (inspectChannel: FeedChannelDirectory['inspectChannel']) =>
    ({ listChannels: jest.fn(), resolveChannel: jest.fn(), inspectChannel: jest.fn(inspectChannel) }) satisfies FeedChannelDirectory;

  it.each<[string, boolean, boolean, object]>([
    ['public turned private keeps the name', false, true, { feedId: FEED, channelId: channel.id, isPrivate: true }],
    ['private turned public takes the name it has now', true, false, { feedId: FEED, channelId: channel.id, isPrivate: false, name: 'now' }],
  ])('records that a channel %s', async (_name, stored, actual, write) => {
    const directory = directoryOf(async () => live(actual));
    const ctx = setup({ directory, settings: settingsRow({ channel: { ...channel, isPrivate: stored } }) });

    await ctx.tick();

    expect(directory.inspectChannel).toHaveBeenCalledTimes(1);
    expect(ctx.settingsRepository.updateChannelPrivacy).toHaveBeenCalledWith(write);
    // The send goes where the settings it read pointed.
    expect(ctx.sent[0].destination).toEqual({ id: channel.id, name: 'daily' });
  });

  it.each<[string, FeedChannelDirectory['inspectChannel']]>([
    ['nothing changed', async () => live(false)],
    ['Slack cannot say', async () => ({ ok: false, code: 'transient' })],
    ['the check throws', async () => Promise.reject(new Error('broken plugin'))],
  ])('sends with the stored values when %s', async (_name, inspect) => {
    const ctx = setup({ directory: directoryOf(inspect) });

    await ctx.tick();

    expect(ctx.settingsRepository.updateChannelPrivacy).not.toHaveBeenCalled();
    expect(ctx.sent).toHaveLength(1);
  });

  it('keeps sending once the owner has left, without asking who the owner is in Slack', async () => {
    const directory = directoryOf(async () => live(true, 'daily'));
    const ctx = setup({ directory, settings: settingsRow({ channel: { ...channel, isPrivate: true } }) });

    await ctx.tick();

    expect(ctx.sent).toHaveLength(1);
    expect(directory.resolveChannel).not.toHaveBeenCalled();
  });

  describe('time', () => {
    beforeEach(() => jest.useFakeTimers({ now: START }));
    afterEach(() => jest.useRealTimers());

    /** Runs one tick over `ms` of fake time and reports the delays the service asked for. */
    const run = async (inspect: FeedChannelDirectory['inspectChannel'], ms: number) => {
      const ctx = setup({ directory: directoryOf(inspect), clock: () => new Date() });
      const spy = jest.spyOn(global, 'setTimeout');
      const ticking = ctx.tick();
      await jest.advanceTimersByTimeAsync(ms);
      await ticking;
      const delays = spy.mock.calls.map(([, delay]) => delay);
      spy.mockRestore();
      return { ctx, delays };
    };

    it('gives up on the check after ten seconds and sends with the rest of the minute', async () => {
      const { ctx, delays } = await run(() => new Promise(() => {}), 10_000);

      expect(ctx.sent).toHaveLength(1);
      expect(delays).toEqual(expect.arrayContaining([10_000, 50_000]));
    });

    it('takes only the time the check took out of the send', async () => {
      const { delays } = await run(async () => {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        return live(false);
      }, 3_000);

      expect(delays).toContain(57_000);
    });
  });
});
