/** RFC-0027 — the Slack channels a feed's digest can be addressed to. */
import { z } from '@hono/zod-openapi';

export const SlackChannelSchema = z.object({ id: z.string(), name: z.string(), isMember: z.boolean() }).strict();
export type SlackChannel = z.infer<typeof SlackChannelSchema>;

/** Why there is no list; the codes a digest driver reports, without the one that needs a destination. */
export const SlackChannelListReasonSchema = z.enum(['not-configured', 'unsupported', 'rate-limited', 'transient', 'rejected']);
export type SlackChannelListReason = z.infer<typeof SlackChannelListReasonSchema>;

export const SlackChannelListResponseSchema = z
  .object({
    available: z.boolean(),
    reason: SlackChannelListReasonSchema.nullable(),
    channels: z.array(SlackChannelSchema),
    truncated: z.boolean(),
  })
  .strict();
export type SlackChannelListResponse = z.infer<typeof SlackChannelListResponseSchema>;
