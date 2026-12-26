import { z } from '@hono/zod-openapi';

import { ARTIFACT_LINK_MAX_LENGTH } from '../util/artifact-link';
import { ApiErrorSchema } from './common';

// `.strict()` rejects unknown fields to prevent client confusion
// if new parameters are added in the future.
export const MintArtifactUrlRequestSchema = z
  .object({
    revisionId: z.string().optional(),
  })
  .strict();
export type MintArtifactUrlRequest = z.infer<typeof MintArtifactUrlRequestSchema>;

/**
 * `type` of the `{ type, height }` message the frame bridge (the script the
 * delivery route appends to a served artifact) posts to the wiki page
 * embedding it, so the page can size the frame to the artifact's content
 * height.
 */
export const ARTIFACT_HEIGHT_MESSAGE_TYPE = 'crowi:artifact-height';

/**
 * `type` of the `{ type }` message the frame bridge posts when Escape is
 * pressed inside the artifact and the artifact did not handle it; key events
 * inside the cross-origin frame never reach the page's own listeners.
 */
export const ARTIFACT_ESCAPE_MESSAGE_TYPE = 'crowi:artifact-escape';

/**
 * `type` of the `{ type }` message posted, once per document, when the
 * artifact's Content-Security-Policy refuses something it tried to do. The
 * browser says so only in the console, so without it neither the reader nor
 * the author can tell that part of the artifact is missing.
 */
export const ARTIFACT_BLOCKED_MESSAGE_TYPE = 'crowi:artifact-blocked';

/**
 * `type` of the `{ type, href, disposition }` message the frame bridge posts
 * when the reader activates a page link inside the artifact. `href` is the raw
 * attribute value; the wiki page parses and authorizes it before navigating.
 */
export const ARTIFACT_NAVIGATE_MESSAGE_TYPE = 'crowi:artifact-navigate';

export const ArtifactNavigateMessageSchema = z
  .object({
    type: z.literal(ARTIFACT_NAVIGATE_MESSAGE_TYPE),
    href: z.string().min(1).max(ARTIFACT_LINK_MAX_LENGTH),
    disposition: z.enum(['same-tab', 'new-tab']),
  })
  .strict();
export type ArtifactNavigateMessage = z.infer<typeof ArtifactNavigateMessageSchema>;

/**
 * `type` of the message the wiki page posts into an artifact to ask where the
 * reader is (`ARTIFACT_STATE_REQUEST_MESSAGE_TYPE`) or to put them back there
 * (`ARTIFACT_STATE_RESTORE_MESSAGE_TYPE`, with `x` / `y`), so the place survives
 * the frame being replaced by a newer revision. The frame bridge answers both
 * with an `ARTIFACT_STATE_MESSAGE_TYPE` message.
 */
export const ARTIFACT_STATE_REQUEST_MESSAGE_TYPE = 'crowi:artifact-state-request';
export const ARTIFACT_STATE_RESTORE_MESSAGE_TYPE = 'crowi:artifact-state-restore';
export const ARTIFACT_STATE_MESSAGE_TYPE = 'crowi:artifact-state';

/** Longest `location.hash` (including `#`) carried over to the next revision. */
export const ARTIFACT_STATE_HASH_MAX_LENGTH = 2000;

/** Comes from the artifact's own (untrusted) document. */
export const ArtifactStateMessageSchema = z
  .object({
    type: z.literal(ARTIFACT_STATE_MESSAGE_TYPE),
    x: z.number().finite(),
    y: z.number().finite(),
    hash: z.string().startsWith('#').max(ARTIFACT_STATE_HASH_MAX_LENGTH).optional(),
  })
  .strict();
export type ArtifactStateMessage = z.infer<typeof ArtifactStateMessageSchema>;

export const MintArtifactUrlResponseSchema = z.object({
  url: z.string(),
  expiresAt: z.string(),
});
export type MintArtifactUrlResponse = z.infer<typeof MintArtifactUrlResponseSchema>;

// Lowercase only, so the id signed into a token is byte-identical to the one the delivery path compares against.
export const MintEmbeddedArtifactUrlRequestSchema = z
  .object({
    attachmentId: z.string().regex(/^[0-9a-f]{24}$/),
  })
  .strict();
export type MintEmbeddedArtifactUrlRequest = z.infer<typeof MintEmbeddedArtifactUrlRequestSchema>;

// Separate error union from ingest rejections; delivery failures
// need their own client-facing distinction.
const ArtifactUrlErrorReasonSchema = z.enum(['NOT_AN_ARTIFACT', 'ARTIFACT_DELIVERY_NOT_CONFIGURED']);

export const ArtifactUrlUnavailableErrorSchema = ApiErrorSchema.extend({
  error: z.object({
    code: z.literal('ARTIFACT_URL_UNAVAILABLE'),
    reason: ArtifactUrlErrorReasonSchema,
    message: z.string(),
  }),
});
export type ArtifactUrlUnavailableError = z.infer<typeof ArtifactUrlUnavailableErrorSchema>;
