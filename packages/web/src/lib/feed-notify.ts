import type {
  FeedNotificationContent,
  FeedNotificationPageScope,
  FeedNotificationSettingsResponse,
  FeedNotificationTiming,
  FeedSummary,
  SlackChannel,
  UpdateFeedSlackNotificationRequest,
} from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';

export const SLACK_CHANNEL_OPTIONS_MAX = 50;

/** `id` and `name` are null for a private channel seen by someone other than the feed owner. */
export type FeedNotifyChannel = { id: string | null; name: string | null; isPrivate: boolean };

export type FeedNotifyForm = {
  crowiEnabled: boolean;
  enabled: boolean;
  channel: FeedNotifyChannel | null;
  timing: FeedNotificationTiming;
  timeOfDay: string;
  content: FeedNotificationContent;
  pageScope: FeedNotificationPageScope;
  /** Shown only; there is no field that changes it. */
  timeZone: string;
};

/** The browser's IANA time zone, or undefined when it does not report one. */
export function browserTimeZone(): string | undefined {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!zone) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    return undefined;
  }
  return zone;
}

export function feedNotifyFormOf({ slack, crowi }: FeedNotificationSettingsResponse): FeedNotifyForm {
  return {
    crowiEnabled: crowi.enabled,
    enabled: slack.enabled,
    channel: slack.channel,
    timing: slack.timing,
    timeOfDay: slack.timeOfDay,
    content: slack.content,
    pageScope: slack.pageScope,
    timeZone: slack.timeZone,
  };
}

const SLACK_FIELDS = ['enabled', 'channel', 'timing', 'timeOfDay', 'content', 'pageScope'] as const;

export function sameFeedNotifyValue<K extends keyof FeedNotifyForm>(key: K, a: FeedNotifyForm[K], b: FeedNotifyForm[K]): boolean {
  if (key !== 'channel') return a === b;
  const left = a as FeedNotifyForm['channel'];
  const right = b as FeedNotifyForm['channel'];
  return left?.id === right?.id;
}

export function isSlackDirty(initial: FeedNotifyForm, form: FeedNotifyForm): boolean {
  return SLACK_FIELDS.some((key) => !sameFeedNotifyValue(key, initial[key], form[key]));
}

/**
 * The changed Slack fields only, or null when there is nothing to send. Turning Slack on for a feed still at the
 * server's `UTC` default also sends the browser's zone.
 */
export function buildSlackPatch(
  initial: FeedNotifyForm,
  form: FeedNotifyForm,
  { enabling, browserZone }: { enabling: boolean; browserZone: string | undefined },
): UpdateFeedSlackNotificationRequest | null {
  const changed = SLACK_FIELDS.filter((key) => !sameFeedNotifyValue(key, initial[key], form[key]));
  if (changed.length === 0) return null;
  const patch = Object.fromEntries(changed.map((key) => [key, form[key]])) as UpdateFeedSlackNotificationRequest;
  // The server reads the name and visibility from Slack.
  if (changed.includes('channel')) patch.channel = form.channel?.id ? { id: form.channel.id } : null;
  if (enabling && initial.timeZone === 'UTC' && browserZone && browserZone !== 'UTC') patch.timeZone = browserZone;
  return patch;
}

export const slackChannelLabel = (name: string): string => `#${name}`;

export function filterSlackChannels(channels: readonly SlackChannel[], query: string): { options: SlackChannel[]; hasMore: boolean } {
  const needle = query.replace(/^#/, '').toLowerCase();
  const found = needle ? channels.filter((channel) => channel.name.toLowerCase().includes(needle)) : channels;
  return { options: found.slice(0, SLACK_CHANNEL_OPTIONS_MAX), hasMore: found.length > SLACK_CHANNEL_OPTIONS_MAX };
}

/** How a feed's Slack delivery reads on the cover and in the feed list. */
export function slackSummaryText(slack: NonNullable<FeedSummary['slack']>): string {
  const time = slack.timeOfDay.replace(/^0/, '');
  const timing =
    slack.timing === 'on_update'
      ? m['feeds.notify.summary_on_update']()
      : slack.timing === 'weekly'
        ? m['feeds.notify.summary_weekly']({ time })
        : m['feeds.notify.summary_daily']({ time });
  const hidden = slack.channelPrivate ? m['feeds.notify.summary_private_channel']() : '';
  return m['feeds.notify.summary']({ channel: slack.channelName ? slackChannelLabel(slack.channelName) : hidden, timing });
}

const FAILURE_MESSAGES: Record<string, () => string> = {
  'not-configured': () => m['feeds.notify.failure.not_configured'](),
  'channel-unavailable': () => m['feeds.notify.failure.channel_unavailable'](),
  'rate-limited': () => m['feeds.notify.failure.rate_limited'](),
  transient: () => m['feeds.notify.failure.transient'](),
  rejected: () => m['feeds.notify.failure.rejected'](),
  unsupported: () => m['feeds.notify.failure.unsupported'](),
  'attempts-exhausted': () => m['feeds.notify.failure.attempts_exhausted'](),
  'evaluation-unavailable': () => m['feeds.notify.failure.evaluation_unavailable'](),
  'definition-invalid': () => m['feeds.notify.failure.definition_invalid'](),
};

export function slackFailureMessage(code: string | null | undefined): string {
  return code && Object.hasOwn(FAILURE_MESSAGES, code) ? FAILURE_MESSAGES[code]() : m['feeds.notify.failure.unknown']();
}

export function testSendFailureMessage(reason: string | undefined): string {
  return `${m['feeds.notify.test_failed']()} ${slackFailureMessage(reason)}`;
}
