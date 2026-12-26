/** RFC-0027 — the notification settings of a saved feed: who may see and change them, and the owner's test send. */
import {
  FEED_NOTIFICATION_LIMITS,
  type FeedNotificationSettingsResponse,
  type FeedSlackChannel,
  type FeedSlackChannelView,
  type UpdateFeedSlackNotificationRequest,
} from '@crowi/api-contract';
import type { FeedChannelDirectory, FeedDigestDriver, FeedDigestFailureCode } from '@crowi/plugin-api';

import type { FeedDeliveryRepository } from 'src/repository/feed-delivery-repository';
import type { FeedNotificationPrefRepository } from 'src/repository/feed-notification-pref-repository';
import type { FeedNotificationRecord, FeedNotificationRepository, FeedNotificationSettingsWrite } from 'src/repository/feed-notification-repository';
import type { FeedRecord, FeedRepository } from 'src/repository/feed-repository';
import { canViewFeedWithRoles, type FeedValidationDetails } from 'src/service/feed';
import { composeFeedDigest, type FeedDeliveryEvaluator, type FeedDigestContentDependencies, sendDigestWithDeadline } from 'src/service/feed-delivery';
import { FEED_DELIVERY_MAX_SCAN_ROWS } from 'src/service/feed-delivery-constants';
import { digestLocaleOf } from 'src/service/feed-delivery-digest';
import type { FeedRoleReader } from 'src/service/feed-role-reader';
import { isValidObjectId } from 'src/util/object-id';
import { isDeletedUserStatus } from 'src/util/response-fields';

export type FeedNotificationDependencies = FeedDigestContentDependencies &
  Readonly<{
    feeds: Pick<FeedRepository, 'findById'>;
    settings: FeedNotificationRepository;
    prefs: FeedNotificationPrefRepository;
    deliveries: Pick<FeedDeliveryRepository, 'removeByFeed'>;
    evaluate: FeedDeliveryEvaluator;
    isReadableByEveryone: (pageId: string) => Promise<boolean>;
    getSlackDriver: () => FeedDigestDriver | null;
    getSlackChannelDirectory: () => FeedChannelDirectory | null;
    roleReader: Pick<FeedRoleReader, 'readViewerRoleIds'>;
  }>;

export type FeedNotificationGetResult = Readonly<{ kind: 'ok'; response: FeedNotificationSettingsResponse }> | Readonly<{ kind: 'not-found' }>;
export type FeedNotificationUpdateResult =
  | Readonly<{ kind: 'ok'; response: FeedNotificationSettingsResponse }>
  | Readonly<{ kind: 'not-found' }>
  | Readonly<{ kind: 'forbidden' }>
  | Readonly<{ kind: 'validation-error'; details: FeedValidationDetails }>
  /** Slack could not be asked about the channel. */
  | Readonly<{ kind: 'unavailable' }>;
export type FeedNotificationCrowiResult = Readonly<{ kind: 'ok'; response: { enabled: boolean } }> | Readonly<{ kind: 'not-found' }>;
export type FeedNotificationTestSendResult =
  | Readonly<{ kind: 'ok' }>
  | Readonly<{ kind: 'not-found' }>
  | Readonly<{ kind: 'forbidden' }>
  | Readonly<{ kind: 'validation-error'; details: FeedValidationDetails }>
  | Readonly<{ kind: 'rate-limited'; retryAfterSeconds: number }>
  | Readonly<{ kind: 'unavailable' }>
  | Readonly<{ kind: 'send-failed'; reason: FeedDigestFailureCode; retryable: boolean }>;

export type FeedNotificationServices = Readonly<{
  getSettings: (input: { actorId: string; feedId: string }) => Promise<FeedNotificationGetResult>;
  updateSlackSettings: (input: {
    actorId: string;
    feedId: string;
    request: UpdateFeedSlackNotificationRequest;
    /** The actor's confirmed address, or null. */
    viewerEmail: string | null;
    now: Date;
  }) => Promise<FeedNotificationUpdateResult>;
  resumeSlack: (input: { actorId: string; feedId: string; now: Date }) => Promise<FeedNotificationUpdateResult>;
  updateCrowiPreference: (input: { actorId: string; feedId: string; enabled: boolean; now: Date }) => Promise<FeedNotificationCrowiResult>;
  testSend: (input: { actorId: string; feedId: string; now: Date }) => Promise<FeedNotificationTestSendResult>;
  removeByFeed: (feedId: string) => Promise<void>;
  /** True only when `actorId` owns the feed and its Slack notification is on. */
  hasEnabledSlackNotification: (input: { actorId: string; feedId: string }) => Promise<boolean>;
}>;

const DEFAULT_SETTINGS = {
  enabled: false,
  channel: null,
  timing: 'daily',
  timeOfDay: '09:00',
  timeZone: 'UTC',
  content: 'title_and_excerpt',
  pageScope: 'everyone',
} as const;

/** Only a confirmed address is taken to Slack: an unconfirmed one can name someone else's account. */
export const confirmedEmailOf = (user: { email?: string | null; emailConfirmedAt?: Date | null }): string | null =>
  user.emailConfirmedAt && user.email ? user.email : null;

/** Said for every channel that cannot be chosen, so that an id cannot be probed for existence. */
const CHANNEL_NOT_SELECTABLE = 'This channel cannot be chosen.';

const channelViewOf = (channel: FeedSlackChannel | null, isOwner: boolean): FeedSlackChannelView | null => {
  if (!channel) return null;
  if (channel.isPrivate && !isOwner) return { id: null, name: null, isPrivate: true };
  return { id: channel.id, name: channel.name, isPrivate: channel.isPrivate };
};

/** The settings write of a request against the current row (D-2, D-3, D-7). `channel` is what the request names, read from Slack. */
const writeOf = (
  current: Pick<FeedNotificationRecord, 'enabled' | 'channel' | 'timing' | 'timeOfDay' | 'timeZone'>,
  request: UpdateFeedSlackNotificationRequest,
  channel: FeedSlackChannel | null,
  now: Date,
): FeedNotificationSettingsWrite => {
  const { channel: requestedChannel, ...fields } = request;
  const set: Record<string, unknown> = { ...fields, ...(requestedChannel !== undefined ? { channel } : {}) };
  const reset = {
    cursor: null,
    paused: null,
    consecutiveFailures: 0,
    consecutivePermanentFailures: 0,
    lastFailure: null,
    retryNotBefore: null,
  };
  const changed = (field: 'timing' | 'timeOfDay' | 'timeZone') => request[field] !== undefined && request[field] !== current[field];
  const scheduleChanged = changed('timing') || changed('timeOfDay') || changed('timeZone');
  const channelChanged = requestedChannel !== undefined && (channel?.id ?? null) !== (current.channel?.id ?? null);
  if (scheduleChanged) set.scheduleChangedAt = now;
  if (scheduleChanged || channelChanged) set.retryNotBefore = null;
  if (channelChanged) set.consecutivePermanentFailures = 0;
  if (request.enabled === true && !current.enabled) Object.assign(set, reset, { enabledAt: now });
  if (request.enabled === false && current.enabled) Object.assign(set, reset, { enabledAt: null, scheduleChangedAt: null });
  return set as FeedNotificationSettingsWrite;
};

export const createFeedNotificationServices = (deps: FeedNotificationDependencies): FeedNotificationServices => {
  /** Same visibility as the feed itself: a feed the actor may not see reads as missing. */
  const findVisible = async (actorId: string, feedId: string): Promise<FeedRecord | null> => {
    if (!isValidObjectId(feedId)) return null;
    const record = await deps.feeds.findById(feedId);
    if (record === null || !(await canViewFeedWithRoles(record, actorId, () => deps.roleReader.readViewerRoleIds(actorId)))) return null;
    return record;
  };

  const findOwned = async (
    actorId: string,
    feedId: string,
  ): Promise<Readonly<{ kind: 'ok'; feed: FeedRecord }> | Readonly<{ kind: 'not-found' }> | Readonly<{ kind: 'forbidden' }>> => {
    const feed = await findVisible(actorId, feedId);
    if (!feed) return { kind: 'not-found' };
    return feed.ownerId === actorId ? { kind: 'ok', feed } : { kind: 'forbidden' };
  };

  const respond = async (actorId: string, feed: FeedRecord): Promise<FeedNotificationSettingsResponse> => {
    const [settings, pref, [owner], lang] = await Promise.all([
      deps.settings.findByFeed(feed.id),
      deps.prefs.findByUserAndFeed(actorId, feed.id),
      deps.users.findByIds([feed.ownerId]),
      deps.readUserLang(feed.ownerId),
    ]);
    const canEdit = feed.ownerId === actorId;
    const slack = settings ?? DEFAULT_SETTINGS;
    return {
      feedId: feed.id,
      owner: { id: feed.ownerId, name: owner && !isDeletedUserStatus(owner.status) ? owner.name || owner.username || '' : '' },
      messageLocale: digestLocaleOf(lang),
      canEdit,
      slack: {
        available: deps.getSlackDriver() !== null,
        enabled: slack.enabled,
        channel: channelViewOf(slack.channel, canEdit),
        timing: slack.timing,
        timeOfDay: slack.timeOfDay,
        timeZone: slack.timeZone,
        content: slack.content,
        pageScope: slack.pageScope,
      },
      ...(canEdit
        ? {
            slackState: {
              paused: Boolean(settings?.paused),
              pausedAt: settings?.paused ? new Date(settings.paused.at).toISOString() : null,
              pauseReason: settings?.paused?.reason ?? null,
              consecutiveFailures: settings?.consecutiveFailures ?? 0,
              lastFailureAt: settings?.lastFailure ? new Date(settings.lastFailure.at).toISOString() : null,
              lastFailureCode: settings?.lastFailure?.code ?? null,
              lastSentAt: settings?.lastSentAt?.toISOString() ?? null,
            },
          }
        : {}),
      crowi: { enabled: pref?.enabled ?? false },
    };
  };

  const ok = async (actorId: string, feed: FeedRecord) => ({ kind: 'ok' as const, response: await respond(actorId, feed) });

  return {
    getSettings: async ({ actorId, feedId }) => {
      const feed = await findVisible(actorId, feedId);
      return feed ? ok(actorId, feed) : { kind: 'not-found' };
    },

    updateSlackSettings: async ({ actorId, feedId, request, viewerEmail, now }) => {
      const owned = await findOwned(actorId, feedId);
      if (owned.kind !== 'ok') return owned;
      // What Slack said, kept across attempts: it is read outside the write.
      let resolved = null as FeedSlackChannel | null;
      // A concurrent write that flips `enabled` or the channel makes the transition stale; it is worked out again once.
      for (let attempt = 0; attempt < 2; attempt++) {
        const current = (await deps.settings.findByFeed(feedId)) ?? DEFAULT_SETTINGS;
        const nextChannelId = request.channel === undefined ? (current.channel?.id ?? null) : (request.channel?.id ?? null);
        const idChanged = nextChannelId !== (current.channel?.id ?? null);
        // Turning it on asks again: nothing checks the channel of a feed that is off.
        const enabling = request.enabled === true && !current.enabled;

        if (nextChannelId !== null && (idChanged || enabling) && resolved?.id !== nextChannelId) {
          const directory = deps.getSlackChannelDirectory();
          if (!directory) return { kind: 'unavailable' };
          const result = await directory.resolveChannel({ id: nextChannelId, viewerEmail }).catch(() => ({ ok: false as const, code: 'transient' as const }));
          if (!result.ok && result.code === 'not-selectable') {
            return { kind: 'validation-error', details: { fieldErrors: { channel: [CHANNEL_NOT_SELECTABLE] }, formErrors: [] } };
          }
          if (!result.ok) return { kind: 'unavailable' };
          resolved = { id: result.channel.id, name: result.channel.name, isPrivate: result.channel.isPrivate };
        }

        const usable = resolved !== null && resolved.id === nextChannelId ? resolved : null;
        const channel = request.channel === null ? null : (usable ?? current.channel);
        if ((request.enabled ?? current.enabled) && !channel) {
          return {
            kind: 'validation-error',
            details: { fieldErrors: { channel: ['A channel is required to turn Slack notifications on.'] }, formErrors: [] },
          };
        }
        // A save that names no channel only corrects what the row already points at.
        if (request.channel === undefined && usable) {
          const same = await deps.settings.updateChannelPrivacy({ feedId, channelId: usable.id, isPrivate: usable.isPrivate, name: usable.name });
          if (!same) continue;
        }
        const set = writeOf(current, request, channel, now);
        if (Object.keys(set).length === 0) break;
        if (await deps.settings.saveSettings({ feedId, expectedEnabled: current.enabled, set })) break;
      }
      return ok(actorId, owned.feed);
    },

    resumeSlack: async ({ actorId, feedId, now }) => {
      const owned = await findOwned(actorId, feedId);
      if (owned.kind !== 'ok') return owned;
      await deps.settings.resume({ feedId, now });
      return ok(actorId, owned.feed);
    },

    updateCrowiPreference: async ({ actorId, feedId, enabled, now }) => {
      if (!(await findVisible(actorId, feedId))) return { kind: 'not-found' };
      await deps.prefs.setEnabled({ userId: actorId, feedId, enabled, now });
      return { kind: 'ok', response: { enabled } };
    },

    testSend: async ({ actorId, feedId, now }) => {
      const owned = await findOwned(actorId, feedId);
      if (owned.kind !== 'ok') return owned;
      const { feed } = owned;
      const settings = await deps.settings.findByFeed(feedId);
      if (!settings?.channel) {
        return { kind: 'validation-error', details: { fieldErrors: { channel: ['A channel is required to send a test message.'] }, formErrors: [] } };
      }
      const cooldownMs = FEED_NOTIFICATION_LIMITS.testSendCooldownSeconds * 1000;
      if (!(await deps.settings.claimTestSend({ feedId, now, cooldownMs }))) {
        const last = (await deps.settings.findByFeed(feedId))?.lastTestAt?.getTime() ?? now.getTime();
        return { kind: 'rate-limited', retryAfterSeconds: Math.max(1, Math.ceil((last + cooldownMs - now.getTime()) / 1000)) };
      }
      const driver = deps.getSlackDriver();
      if (!driver) return { kind: 'unavailable' };
      // No `since`, and nothing is recorded: the test must not move where the real delivery stands.
      const evaluation = await deps.evaluate({
        feed,
        actorId: feed.ownerId,
        limit: FEED_NOTIFICATION_LIMITS.maxItemsPerDigest,
        maxScanRows: FEED_DELIVERY_MAX_SCAN_ROWS,
        now,
        ...(settings.pageScope === 'everyone' ? { accept: deps.isReadableByEveryone } : {}),
      });
      if (evaluation.kind === 'validation-error') return evaluation;
      if (evaluation.kind !== 'ok') return { kind: 'unavailable' };
      const digest = await composeFeedDigest(deps, {
        feed,
        destination: settings.channel,
        content: settings.content,
        candidates: evaluation.candidates,
        totalItems: evaluation.totalItems,
        truncated: evaluation.truncated,
        slotKey: 'test',
        now,
        test: true,
      });
      const result = await sendDigestWithDeadline(driver, digest);
      return result.ok ? { kind: 'ok' } : { kind: 'send-failed', reason: result.code, retryable: result.retryable };
    },

    removeByFeed: async (feedId) => {
      await Promise.all([deps.settings.removeByFeed(feedId), deps.prefs.removeByFeed(feedId), deps.deliveries.removeByFeed(feedId)]);
    },

    hasEnabledSlackNotification: async ({ actorId, feedId }) => {
      const owned = await findOwned(actorId, feedId);
      return owned.kind === 'ok' && Boolean((await deps.settings.findByFeed(feedId))?.enabled);
    },
  };
};
