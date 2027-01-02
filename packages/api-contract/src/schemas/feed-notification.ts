/**
 * RFC-0027 — notification settings of a saved feed: the Slack digest (owned by the feed owner) and each reader's own
 * Crowi notification switch.
 */
import { z } from '@hono/zod-openapi';

import { ApiErrorSchema } from './common';

export const FEED_NOTIFICATION_LIMITS = {
  maxChannelIdLength: 64,
  maxChannelNameLength: 80,
  maxItemsPerDigest: 10,
  scanLimit: 50,
  testSendCooldownSeconds: 60,
  maxConsecutiveFailures: 3,
} as const;

export const FeedNotificationTimingSchema = z.enum(['daily', 'weekly', 'on_update']);
export type FeedNotificationTiming = z.infer<typeof FeedNotificationTimingSchema>;
export const FeedNotificationContentSchema = z.enum(['title_and_excerpt', 'title_only']);
export type FeedNotificationContent = z.infer<typeof FeedNotificationContentSchema>;
export const FeedNotificationPageScopeSchema = z.enum(['everyone', 'owner_readable']);
export type FeedNotificationPageScope = z.infer<typeof FeedNotificationPageScopeSchema>;

const SlackChannelIdSchema = z
  .string()
  .max(FEED_NOTIFICATION_LIMITS.maxChannelIdLength)
  .regex(/^[CG][A-Z0-9]{6,}$/, 'must be a Slack channel id');

/** The stored channel. */
export const FeedSlackChannelSchema = z
  .object({
    id: SlackChannelIdSchema,
    name: z
      .string()
      .min(1)
      .max(FEED_NOTIFICATION_LIMITS.maxChannelNameLength)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
      .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/, 'must not contain control characters'),
    isPrivate: z.boolean(),
  })
  .strict();
export type FeedSlackChannel = z.infer<typeof FeedSlackChannelSchema>;

/** A save names the channel by id; the server reads its name and visibility from Slack. */
export const FeedSlackChannelRefSchema = z.object({ id: SlackChannelIdSchema }).strict();
export type FeedSlackChannelRef = z.infer<typeof FeedSlackChannelRefSchema>;

/** The channel as a response shows it: someone other than the feed owner gets no id or name of a private channel. */
export const FeedSlackChannelViewSchema = z.object({ id: z.string().nullable(), name: z.string().nullable(), isPrivate: z.boolean() });
export type FeedSlackChannelView = z.infer<typeof FeedSlackChannelViewSchema>;

const isTimeZone = (timeZone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
};

const TimeOfDaySchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM');
const TimeZoneSchema = z.string().min(1).max(64).refine(isTimeZone, 'must be an IANA time zone name');

export const FeedSlackSettingsSchema = z.object({
  /** Whether a plugin that can post digests is installed. */
  available: z.boolean(),
  enabled: z.boolean(),
  channel: FeedSlackChannelViewSchema.nullable(),
  timing: FeedNotificationTimingSchema,
  timeOfDay: z.string(),
  timeZone: z.string(),
  content: FeedNotificationContentSchema,
  pageScope: FeedNotificationPageScopeSchema,
});
export type FeedSlackSettings = z.infer<typeof FeedSlackSettingsSchema>;

/** What a digest driver may report. */
const FeedDigestFailureCodeSchema = z.enum(['not-configured', 'channel-unavailable', 'rate-limited', 'transient', 'rejected', 'unsupported']);

export const FeedSlackFailureCodeSchema = z.enum([
  ...FeedDigestFailureCodeSchema.options,
  'attempts-exhausted',
  'evaluation-unavailable',
  'definition-invalid',
]);
export type FeedSlackFailureCode = z.infer<typeof FeedSlackFailureCodeSchema>;

export const FeedSlackStateSchema = z.object({
  paused: z.boolean(),
  pausedAt: z.string().nullable(),
  pauseReason: z.literal('failed').nullable(),
  consecutiveFailures: z.number().int().nonnegative(),
  lastFailureAt: z.string().nullable(),
  lastFailureCode: FeedSlackFailureCodeSchema.nullable(),
  lastSentAt: z.string().nullable(),
});
export type FeedSlackState = z.infer<typeof FeedSlackStateSchema>;

export const FeedNotificationSettingsResponseSchema = z.object({
  feedId: z.string(),
  owner: z.object({ id: z.string(), name: z.string() }),
  /** Language of the Slack message, from the owner's setting. */
  messageLocale: z.enum(['en', 'ja']),
  canEdit: z.boolean(),
  slack: FeedSlackSettingsSchema,
  /** Returned to the owner only. */
  slackState: FeedSlackStateSchema.optional(),
  crowi: z.object({ enabled: z.boolean() }),
});
export type FeedNotificationSettingsResponse = z.infer<typeof FeedNotificationSettingsResponseSchema>;

export const UpdateFeedSlackNotificationRequestSchema = z
  .object({
    enabled: z.boolean().optional(),
    channel: FeedSlackChannelRefSchema.nullable().optional(),
    timing: FeedNotificationTimingSchema.optional(),
    timeOfDay: TimeOfDaySchema.optional(),
    timeZone: TimeZoneSchema.optional(),
    content: FeedNotificationContentSchema.optional(),
    pageScope: FeedNotificationPageScopeSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.enabled === true && value.channel === null) {
      ctx.addIssue({ code: 'custom', path: ['channel'], message: 'A channel is required to turn Slack notifications on.' });
    }
  });
export type UpdateFeedSlackNotificationRequest = z.infer<typeof UpdateFeedSlackNotificationRequestSchema>;

export const UpdateFeedCrowiNotificationRequestSchema = z.object({ enabled: z.boolean() }).strict();
export type UpdateFeedCrowiNotificationRequest = z.infer<typeof UpdateFeedCrowiNotificationRequestSchema>;

export const FeedNotificationCrowiResponseSchema = z.object({ enabled: z.boolean() });
export type FeedNotificationCrowiResponse = z.infer<typeof FeedNotificationCrowiResponseSchema>;

export const FeedDigestSendFailedErrorSchema = ApiErrorSchema.extend({
  error: z.object({
    code: z.literal('FEED_DIGEST_SEND_FAILED'),
    message: z.string(),
    details: z.object({
      reason: FeedDigestFailureCodeSchema,
      retryable: z.boolean(),
    }),
  }),
});
export type FeedDigestSendFailedError = z.infer<typeof FeedDigestSendFailedErrorSchema>;
