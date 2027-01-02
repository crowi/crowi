/**
 * RFC-0027 — sends the scheduled digests of saved feeds. Several replicas may run it at once: a slot is one row (unique
 * index), a row is sent by whoever claims it, and a terminal write misses once another claim has taken the row over.
 * A crash between a successful post and the write that records it sends that digest again (at-least-once).
 *
 * Logs carry ids, slot keys and codes only, never an error object: a provider or driver message can quote page text.
 */
import { FEED_NOTIFICATION_LIMITS, type FeedSlackFailureCode, UserPublicStatus } from '@crowi/api-contract';
import type { FeedChannelDirectory, FeedDigest, FeedDigestDriver, FeedDigestSendResult } from '@crowi/plugin-api';
import Debug from 'debug';

import type { FeedDeliveryReason } from 'src/models/feed-delivery';
import type { FeedDeliveryRecord, FeedDeliveryRepository } from 'src/repository/feed-delivery-repository';
import type { FeedNotificationPrefRecord, FeedNotificationPrefRepository } from 'src/repository/feed-notification-pref-repository';
import type { FeedNotificationRecord, FeedNotificationRepository } from 'src/repository/feed-notification-repository';
import type { FeedRecord, FeedRepository } from 'src/repository/feed-repository';
import type { PageListRowSource } from 'src/repository/page-repository';
import type { RevisionRepository } from 'src/repository/revision-repository';
import type { UserRepository } from 'src/repository/user-repository';
import { canViewFeedWithRoles, type FeedServices, readRevisionExcerpts } from 'src/service/feed';
import type { FeedPosition } from 'src/service/feed-cursor';
import {
  CROWI_DELIVERY_TARGET,
  FEED_DELIVERY_BACKOFF_BASE_MS,
  FEED_DELIVERY_BACKOFF_MAX_MS,
  FEED_DELIVERY_DEADLINE_MS,
  FEED_DELIVERY_INSPECT_TIMEOUT_MS,
  FEED_DELIVERY_MAX_ATTEMPTS,
  FEED_DELIVERY_MAX_CLAIMS_PER_TICK,
  FEED_DELIVERY_MAX_CONSECUTIVE_FAILURES,
  FEED_DELIVERY_MAX_FEEDS_PER_TICK,
  FEED_DELIVERY_MAX_SCAN_ROWS,
  FEED_DELIVERY_PERMANENT_CODES,
  FEED_DELIVERY_RETRY_BACKOFF_MS,
  FEED_DELIVERY_SCAN_LIMIT,
} from 'src/service/feed-delivery-constants';
import { buildFeedDigest, type DigestSourceItem, digestLocaleOf } from 'src/service/feed-delivery-digest';
import {
  crowiSlotKeyOf,
  FEED_DELIVERY_UPDATE_WINDOW_MS,
  onUpdateSlotStart,
  scheduleFloorOf,
  scheduleHashOf,
  scheduleHashOfSlotKey,
  slackDueSlot,
} from 'src/service/feed-delivery-schedule';
import type { FeedRoleReader } from 'src/service/feed-role-reader';
import { isDeletedUserStatus } from 'src/util/response-fields';

export * from 'src/service/feed-delivery-constants';
export { FEED_DELIVERY_UPDATE_WINDOW_MS };

const debug = Debug('crowi:service:feed-delivery');

export type FeedDeliveryEvaluator = FeedServices['evaluateFeedForDelivery'];
/** One page of a digest candidate; its `revision.id` names the revision the excerpt is read from. */
export type FeedDeliveryCandidate = PageListRowSource;

export type FeedDigestContentDependencies = Readonly<{
  users: Pick<UserRepository, 'findByIds'>;
  revisions: Pick<RevisionRepository, 'findRenderSources'>;
  readUserLang: (userId: string) => Promise<string | null>;
  baseUrl: () => string | null;
}>;

/** Writes the bell notifications of a feed. */
export type FeedNotificationWriter = Readonly<{
  /** Returns the id of the new row. */
  createFeedDigest: (input: { userId: string; feedId: string; itemCount: number; truncated: boolean; createdAt: Date }) => Promise<string>;
  removeFeedDigest: (input: { id: string; userId: string }) => Promise<void>;
  createFeedPaused: (input: { userId: string; feedId: string; createdAt: Date }) => Promise<void>;
}>;

export type FeedDeliveryDependencies = FeedDigestContentDependencies &
  Readonly<{
    feeds: Pick<FeedRepository, 'findById'>;
    settings: FeedNotificationRepository;
    deliveries: FeedDeliveryRepository;
    prefs: Pick<FeedNotificationPrefRepository, 'listEnabledFeedIds' | 'findEnabledByFeed' | 'advanceCursor' | 'markNotified'>;
    notifications: FeedNotificationWriter;
    evaluate: FeedDeliveryEvaluator;
    isReadableByEveryone: (pageId: string) => Promise<boolean>;
    getSlackDriver: () => FeedDigestDriver | null;
    getSlackChannelDirectory: () => FeedChannelDirectory | null;
    roleReader: Pick<FeedRoleReader, 'readViewerRoleIds'>;
    now: () => Date;
    /** One per process. */
    leaseOwner: string;
  }>;

export type FeedDeliveryServices = Readonly<{
  /** `feedScanCursor` continues a settings scan that did not finish; pass back what the last tick returned. */
  tick: (input: { feedScanCursor: string | null; isStopping?: () => boolean }) => Promise<{ feedScanCursor: string | null }>;
}>;

/** The digest of already authorized candidates, newest first. */
export const composeFeedDigest = async (
  deps: FeedDigestContentDependencies,
  input: Readonly<{
    feed: FeedRecord;
    destination: NonNullable<FeedNotificationRecord['channel']>;
    content: FeedNotificationRecord['content'];
    candidates: readonly FeedDeliveryCandidate[];
    totalItems: number;
    truncated: boolean;
    slotKey: string;
    now: Date;
    test: boolean;
  }>,
): Promise<FeedDigest> => {
  const { feed, candidates, content } = input;
  const shown = candidates.filter((row) => row.updatedAt instanceof Date).slice(0, FEED_NOTIFICATION_LIMITS.maxItemsPerDigest);
  const excerpts = content === 'title_and_excerpt' ? await readRevisionExcerpts(deps.revisions, shown) : new Map<string, string>();
  const authorIds = [...new Set(shown.flatMap((row) => (row.lastUpdateUser ? [row.lastUpdateUser.id] : [])))];
  const authors = new Map((authorIds.length > 0 ? await deps.users.findByIds(authorIds) : []).map((user) => [user.id, user]));
  const authorName = (id: string | undefined): string | null => {
    const user = id === undefined ? undefined : authors.get(id);
    return !user || isDeletedUserStatus(user.status) ? null : user.name || user.username || null;
  };
  const items: DigestSourceItem[] = shown.map((row) => ({
    pageId: row.id,
    path: row.path,
    updatedAt: row.updatedAt as Date,
    author: authorName(row.lastUpdateUser?.id),
    excerpt: (row.revision?.id ? excerpts.get(row.revision.id) : undefined) ?? null,
  }));
  return buildFeedDigest({
    locale: digestLocaleOf(await deps.readUserLang(feed.ownerId)),
    feed: { id: feed.id, name: feed.name },
    baseUrl: deps.baseUrl(),
    destination: input.destination,
    items,
    totalItems: input.totalItems,
    truncated: input.truncated,
    slotKey: input.slotKey,
    scheduledAt: input.now,
    test: input.test,
  });
};

const TIMED_OUT: FeedDigestSendResult = { ok: false, code: 'transient', retryable: true };

/** `onTimeout` when `work` has not settled in time; its rejection is passed on. */
const withinDeadline = async <T, F>(work: Promise<T>, timeoutMs: number, onTimeout: F): Promise<T | F> => {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<F>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout), timeoutMs);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
};

/** A driver that hangs or throws reads as a transient failure. */
export const sendDigestWithDeadline = async (
  driver: FeedDigestDriver,
  digest: FeedDigest,
  timeoutMs: number = FEED_DELIVERY_DEADLINE_MS,
): Promise<FeedDigestSendResult> => {
  try {
    return await withinDeadline(driver.sendDigest(digest), timeoutMs, TIMED_OUT);
  } catch {
    return TIMED_OUT;
  }
};

/** Pages after this position are new: the later of when the notification was turned on and what was last delivered. */
export const baselineOf = (enabledAt: Date | null, cursor: FeedPosition | null): FeedPosition => {
  const floor: FeedPosition = { updatedAt: enabledAt ?? new Date(0), id: '000000000000000000000000' };
  if (!cursor?.updatedAt) return floor;
  const at = floor.updatedAt as Date;
  return cursor.updatedAt > at || (cursor.updatedAt.getTime() === at.getTime() && cursor.id > floor.id) ? cursor : floor;
};

const retryNotBeforeFor = (at: Date) => (consecutiveFailures: number) =>
  new Date(at.getTime() + Math.min(FEED_DELIVERY_BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1), FEED_DELIVERY_BACKOFF_MAX_MS));

type FailureInput = Readonly<{ code: FeedSlackFailureCode; retryable: boolean; reason: FeedDeliveryReason }>;

export const createFeedDeliveryServices = (deps: FeedDeliveryDependencies): FeedDeliveryServices => {
  const claimOf = (row: FeedDeliveryRecord) => ({ id: row.id, leaseOwner: deps.leaseOwner, attempts: row.attempts, now: deps.now() });

  const skip = async (row: FeedDeliveryRecord, reason: FeedDeliveryReason): Promise<boolean> => {
    const written = await deps.deliveries.markSkipped({ ...claimOf(row), reason });
    debug('skipped %s %s %s', row.feedId, row.slotKey, reason);
    return written;
  };

  /** Best effort: the pause already holds, and the settings screen shows it either way. */
  const notifyOwnerPaused = async (feedId: string, at: Date): Promise<void> => {
    try {
      const feed = await deps.feeds.findById(feedId);
      if (feed) await deps.notifications.createFeedPaused({ userId: feed.ownerId, feedId, createdAt: at });
    } catch {
      debug('pause not notified %s', feedId);
    }
  };

  const recordFailure = async (feedId: string, code: FeedSlackFailureCode, permanent: boolean): Promise<void> => {
    const at = deps.now();
    const { pausedNow } = await deps.settings.recordFailure({
      feedId,
      code,
      at,
      permanent,
      pauseAfter: FEED_DELIVERY_MAX_CONSECUTIVE_FAILURES,
      retryNotBeforeFor: retryNotBeforeFor(at),
    });
    if (pausedNow) await notifyOwnerPaused(feedId, at);
  };

  const failDelivery = async (row: FeedDeliveryRecord, { code, retryable, reason }: FailureInput): Promise<void> => {
    debug('failed %s %s %s attempts=%d', row.feedId, row.slotKey, code, row.attempts);
    const claim = claimOf(row);
    if (retryable && row.attempts < FEED_DELIVERY_MAX_ATTEMPTS) {
      await deps.deliveries.markRetry({ ...claim, runAt: new Date(claim.now.getTime() + FEED_DELIVERY_RETRY_BACKOFF_MS) });
      return;
    }
    // A write that misses means the lease was lost: whoever holds the row now counts the outcome.
    if (!(await deps.deliveries.markFailed({ ...claim, reason }))) return;
    if (row.target === 'slack') await recordFailure(row.feedId, code, FEED_DELIVERY_PERMANENT_CODES.has(code));
  };

  /** True when the row still belongs to the schedule it was made for. */
  const isCurrentSlot = (row: FeedDeliveryRecord, settings: FeedNotificationRecord): boolean => {
    if (scheduleHashOfSlotKey(row.slotKey) !== scheduleHashOf(settings)) return false;
    // A retry may cross a window boundary, so only the schedule has to match.
    if (row.attempts > 1) return true;
    if (settings.timing === 'on_update') return onUpdateSlotStart(row.slotKey) >= scheduleFloorOf(settings);
    return slackDueSlot(settings, deps.now())?.key === row.slotKey;
  };

  /**
   * A channel can turn private or public after it was saved, and names are shown by that. Best effort: the send goes on
   * with the stored values when Slack cannot say. Returns the time the check took.
   */
  const syncChannelPrivacy = async (feedId: string, channel: NonNullable<FeedNotificationRecord['channel']>): Promise<number> => {
    const directory = deps.getSlackChannelDirectory();
    if (!directory) return 0;
    const startedAt = deps.now().getTime();
    let live: Awaited<ReturnType<FeedChannelDirectory['inspectChannel']>> | null = null;
    try {
      live = await withinDeadline(directory.inspectChannel({ id: channel.id }), FEED_DELIVERY_INSPECT_TIMEOUT_MS, null);
    } catch {
      debug('channel not checked %s', feedId);
    }
    const elapsed = deps.now().getTime() - startedAt;
    if (live?.ok && live.channel.isPrivate !== channel.isPrivate) {
      // A name that was never public is not shown: turning public takes the name it has now.
      await deps.settings.updateChannelPrivacy({
        feedId,
        channelId: channel.id,
        isPrivate: live.channel.isPrivate,
        ...(live.channel.isPrivate ? {} : { name: live.channel.name }),
      });
    }
    return elapsed;
  };

  const deliverSlack = async (row: FeedDeliveryRecord, phase: { reason: FeedDeliveryReason }): Promise<void> => {
    const feed = await deps.feeds.findById(row.feedId);
    if (!feed) return void (await skip(row, 'feed-missing'));
    const settings = await deps.settings.findByFeed(row.feedId);
    if (!settings?.enabled) return void (await skip(row, 'disabled'));
    if (settings.paused) return void (await skip(row, 'paused'));
    if (!isCurrentSlot(row, settings)) return void (await skip(row, 'schedule-changed'));
    const [owner] = await deps.users.findByIds([feed.ownerId]);
    if (owner?.status !== UserPublicStatus.ACTIVE) return void (await skip(row, 'owner-inactive'));
    const driver = deps.getSlackDriver();
    if (!driver || !settings.channel) return void (await skip(row, 'driver-unavailable'));
    const inspectElapsed = await syncChannelPrivacy(row.feedId, settings.channel);

    const since: FeedPosition = baselineOf(settings.enabledAt, settings.cursor);
    const evaluation = await deps.evaluate({
      feed,
      actorId: feed.ownerId,
      since,
      limit: FEED_DELIVERY_SCAN_LIMIT,
      maxScanRows: FEED_DELIVERY_MAX_SCAN_ROWS,
      now: deps.now(),
      ...(settings.pageScope === 'everyone' ? { accept: deps.isReadableByEveryone } : {}),
    });
    if (evaluation.kind === 'validation-error') {
      if (await skip(row, 'definition-invalid')) await deps.settings.recordProblem({ feedId: row.feedId, code: 'definition-invalid', at: deps.now() });
      return;
    }
    if (evaluation.kind === 'unavailable') return failDelivery(row, { code: 'transient', retryable: true, reason: 'evaluation-unavailable' });
    if (evaluation.kind === 'degraded') {
      // A rebuild finishes without the owner acting, so it must not count towards pausing.
      const code = evaluation.reason === 'unsupported' || evaluation.reason === 'not-configured' ? evaluation.reason : 'transient';
      return failDelivery(row, { code, retryable: false, reason: 'evaluation-unavailable' });
    }

    const { newest } = evaluation;
    const advance = async () => {
      if (newest) await deps.settings.advanceCursor({ feedId: row.feedId, from: settings.cursor, to: newest });
    };
    if (evaluation.candidates.length === 0) {
      if (!evaluation.hasRaw) return void (await skip(row, 'no-new-pages'));
      if (await skip(row, 'page-scope-filtered')) await advance();
      return;
    }

    const digest = await composeFeedDigest(deps, {
      feed,
      destination: settings.channel,
      content: settings.content,
      candidates: evaluation.candidates,
      totalItems: evaluation.totalItems,
      truncated: evaluation.truncated,
      slotKey: row.slotKey,
      now: deps.now(),
      test: false,
    });
    phase.reason = 'send-failed';
    const result = await sendDigestWithDeadline(driver, digest, FEED_DELIVERY_DEADLINE_MS - inspectElapsed);
    if (!result.ok) return failDelivery(row, { code: result.code, retryable: result.retryable, reason: 'send-failed' });
    if (!(await deps.deliveries.markSent({ ...claimOf(row), itemCount: evaluation.totalItems }))) return;
    await advance();
    await deps.settings.clearFailure({ feedId: row.feedId, sentAt: deps.now() });
    debug('sent %s %s %d', row.feedId, row.slotKey, evaluation.totalItems);
  };

  /** True when this recipient was told about new pages. */
  const notifyRecipient = async (feed: FeedRecord, pref: FeedNotificationPrefRecord): Promise<boolean> => {
    const { userId } = pref;
    const [recipient] = await deps.users.findByIds([userId]);
    if (recipient?.status !== UserPublicStatus.ACTIVE) return false;
    if (!(await canViewFeedWithRoles(feed, userId, () => deps.roleReader.readViewerRoleIds(userId)))) return false;

    const evaluation = await deps.evaluate({
      feed,
      actorId: userId,
      since: baselineOf(pref.enabledAt, pref.cursor),
      limit: FEED_DELIVERY_SCAN_LIMIT,
      maxScanRows: FEED_DELIVERY_MAX_SCAN_ROWS,
      now: deps.now(),
      excludeLastUpdateUser: userId,
    });
    // The cursor stays, so the next window picks these pages up again.
    if (evaluation.kind !== 'ok' || evaluation.candidates.length === 0 || !evaluation.newest) return false;

    const createdAt = deps.now();
    const id = await deps.notifications.createFeedDigest({
      userId,
      feedId: feed.id,
      itemCount: evaluation.totalItems,
      truncated: evaluation.truncated,
      createdAt,
    });
    // Another run of the same row moved the cursor first: its notification is the one that stays.
    if (!(await deps.prefs.advanceCursor({ userId, feedId: feed.id, from: pref.cursor, to: evaluation.newest }))) {
      await deps.notifications.removeFeedDigest({ id, userId });
      return false;
    }
    await deps.prefs.markNotified({ userId, feedId: feed.id, at: createdAt });
    return true;
  };

  const deliverCrowi = async (row: FeedDeliveryRecord): Promise<void> => {
    const feed = await deps.feeds.findById(row.feedId);
    if (!feed) return void (await skip(row, 'feed-missing'));
    const prefs = await deps.prefs.findEnabledByFeed(row.feedId);
    if (prefs.length === 0) return void (await skip(row, 'disabled'));
    let notified = 0;
    for (const pref of prefs) {
      try {
        if (await notifyRecipient(feed, pref)) notified++;
      } catch {
        debug('recipient skipped %s %s', row.feedId, pref.userId);
      }
    }
    // A lost lease changes nothing here: the notifications whose cursor moved are delivered.
    await deps.deliveries.markSent({ ...claimOf(row), itemCount: notified });
    debug('sent %s %s %d', row.feedId, row.slotKey, notified);
  };

  const deliver = async (row: FeedDeliveryRecord): Promise<void> => {
    const phase: { reason: FeedDeliveryReason } = { reason: 'evaluation-unavailable' };
    try {
      if (row.target === 'slack') await deliverSlack(row, phase);
      else await deliverCrowi(row);
    } catch {
      try {
        await failDelivery(row, { code: 'transient', retryable: true, reason: phase.reason });
      } catch {
        // The lease expires and another claim takes the row over.
        debug('failure not recorded %s %s', row.feedId, row.slotKey);
      }
    }
  };

  const prepareSlackRows = async (feedScanCursor: string | null): Promise<string | null> => {
    const now = deps.now();
    const page = await deps.settings.findEnabled({ afterId: feedScanCursor, limit: FEED_DELIVERY_MAX_FEEDS_PER_TICK });
    for (const settings of page) {
      try {
        if (settings.timing === 'on_update' && settings.retryNotBefore && now < settings.retryNotBefore) continue;
        const slot = slackDueSlot(settings, now);
        if (slot) await deps.deliveries.ensurePending({ feedId: settings.feedId, target: 'slack', slotKey: slot.key, runAt: now });
      } catch {
        debug('slot not prepared %s', settings.feedId);
      }
    }
    return page.length === FEED_DELIVERY_MAX_FEEDS_PER_TICK ? page[page.length - 1].id : null;
  };

  /** One row per feed and window, whatever the number of recipients. */
  let lastCrowiBucket: number | null = null;
  const prepareCrowiRows = async (): Promise<void> => {
    const now = deps.now();
    const bucket = Math.floor(now.getTime() / FEED_DELIVERY_UPDATE_WINDOW_MS);
    if (bucket === lastCrowiBucket) return;
    for (const feedId of await deps.prefs.listEnabledFeedIds()) {
      try {
        await deps.deliveries.ensurePending({ feedId, target: CROWI_DELIVERY_TARGET, slotKey: crowiSlotKeyOf(bucket), runAt: now });
      } catch {
        debug('slot not prepared %s', feedId);
      }
    }
    lastCrowiBucket = bucket;
  };

  return {
    tick: async ({ feedScanCursor, isStopping = () => false }) => {
      if (isStopping()) return { feedScanCursor };
      const nextCursor = await prepareSlackRows(feedScanCursor);
      await prepareCrowiRows();
      for (const row of await deps.deliveries.sweepExhausted({ now: deps.now(), limit: FEED_DELIVERY_MAX_CLAIMS_PER_TICK })) {
        if (row.target === 'slack') await recordFailure(row.feedId, 'attempts-exhausted', false);
      }
      // The clock is read per claim: a slow send must not leave the next row with a lease that is already over.
      for (let claimed = 0; claimed < FEED_DELIVERY_MAX_CLAIMS_PER_TICK && !isStopping(); claimed++) {
        const row = await deps.deliveries.claimNext({ leaseOwner: deps.leaseOwner, now: deps.now() });
        if (!row) break;
        await deliver(row);
      }
      return { feedScanCursor: nextCursor };
    },
  };
};
