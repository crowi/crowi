/** RFC-0027 — the Slack channels a feed's digest can be addressed to. */
import { z } from '@hono/zod-openapi';

export const SlackChannelSchema = z.object({ id: z.string(), name: z.string(), isMember: z.boolean(), isPrivate: z.boolean() }).strict();
export type SlackChannel = z.infer<typeof SlackChannelSchema>;

/** Why there is no list; the codes a digest driver reports, without the one that needs a destination. */
export const SlackChannelListReasonSchema = z.enum(['not-configured', 'unsupported', 'rate-limited', 'transient', 'rejected']);
export type SlackChannelListReason = z.infer<typeof SlackChannelListReasonSchema>;

/** Why private channels are, or are not, part of the list. */
export const SlackChannelPrivateChannelsSchema = z.enum(['included', 'app-update-needed', 'no-email', 'no-slack-user', 'unavailable']);
export type SlackChannelPrivateChannels = z.infer<typeof SlackChannelPrivateChannelsSchema>;

export const SlackChannelListResponseSchema = z
  .object({
    available: z.boolean(),
    reason: SlackChannelListReasonSchema.nullable(),
    channels: z.array(SlackChannelSchema),
    truncated: z.boolean(),
    privateChannels: SlackChannelPrivateChannelsSchema,
  })
  .strict();
export type SlackChannelListResponse = z.infer<typeof SlackChannelListResponseSchema>;
