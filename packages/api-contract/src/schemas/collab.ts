import { z } from '@hono/zod-openapi';
import { UserPublicSchema } from './user-public';

/**
 * RFC-0003 shared schemas for the realtime collaborative editing
 * feature. Phase 1 introduces only the types — they are wired into
 * the actual ts-rest contracts and Hocuspocus message handlers in
 * later phases:
 *
 *   - Phase 2 (`GET /api/pages/:id/yjs-token`) consumes
 *     `WsTokenResponseSchema`.
 *   - Phase 5 (Hocuspocus custom message handler) consumes
 *     `CollabSaveMessageSchema` and `CollabSaveErrorSchema`.
 *   - Phase 7 (Revision list view) and the page-detail flow consume
 *     `ContributorRefSchema`.
 *
 * Keeping the types here (and not in `page.ts`) keeps the
 * collaborative additions discoverable as one bundle and avoids
 * polluting the legacy page contract with v2.0-only fields.
 */

/**
 * Public user shape surfaced for collaboration UI (Save author /
 * contributors / awareness presence). Re-export of `UserPublicSchema`
 * under a more intent-revealing alias.
 */
export const ContributorRefSchema = UserPublicSchema;
export type ContributorRef = z.infer<typeof ContributorRefSchema>;

/**
 * `Revision.type` discriminator: every 10th checkpoint stores the
 * full Y.Doc state (`'snapshot'`), the 9 in between only the binary
 * delta from the previous revision (`'incremental'`). Undefined on
 * pre-RFC-0003 revisions and treated as `'snapshot'` by callers.
 *
 * Defined once here so the Mongoose model (`packages/api/src/models/
 * revision.ts`) and the wire-format `RevisionSchema` (`./page.ts`)
 * never drift — without this anchor the enum had two literal
 * declarations and Phase 5 risked widening one without the other.
 */
export const RevisionTypeSchema = z.enum(['snapshot', 'incremental']);
export type RevisionType = z.infer<typeof RevisionTypeSchema>;

/**
 * Response body of the Phase 2 wsToken endpoint
 * (`GET /api/pages/:id/yjs-token`). The Hocuspocus client
 * (`HocuspocusProvider`) takes the `wsToken` and presents it on
 * connect; the server validates it via `onAuthenticate`.
 *
 *   - `wsToken`     — short-lived JWT (5 min)
 *   - `pageId`      — the page id this token is scoped to (mirrors
 *                     the request param; clients use this to detect
 *                     misroute)
 *   - `expiresAt`   — ISO 8601 timestamp; clients use this to
 *                     proactively refresh before WebSocket close
 *   - `readonly`    — `true` once the 20-user editor cap is reached;
 *                     readonly clients still subscribe to live
 *                     updates but their writes are rejected by
 *                     Hocuspocus.
 *
 * Round 2 (Decision 1): the save optimistic lock moved SERVER-SIDE — it is
 * now anchored to the revision the server's Hocuspocus document was
 * materialised from, not to a client-pinned base. The wsToken response no
 * longer carries `currentRevision` (the client never pins / echoes a base
 * any more).
 */
export const WsTokenResponseSchema = z.object({
  wsToken: z.string(),
  pageId: z.string(),
  expiresAt: z.string(),
  readonly: z.boolean(),
});
export type WsTokenResponse = z.infer<typeof WsTokenResponseSchema>;

const ObjectIdHexSchema = z.string().regex(/^[0-9a-f]{24}$/);
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const SerializedLegacyAccessVectorV1Schema = z
  .object({
    version: z.literal(1),
    authorityMode: z.literal('legacy'),
    pageId: ObjectIdHexSchema,
    pageAccessGeneration: z.number().int().nonnegative(),
    effectivePolicyId: ObjectIdHexSchema.nullable(),
    actorId: ObjectIdHexSchema,
    authorityVersion: z.number().int().nonnegative(),
    legacyPageAuthorizationDigest: Sha256HexSchema,
  })
  .strict();

export const SerializedModelAccessVectorV1Schema = z
  .object({
    version: z.literal(1),
    authorityMode: z.literal('model'),
    pageId: ObjectIdHexSchema,
    pageAccessGeneration: z.number().int().nonnegative(),
    effectivePolicyId: ObjectIdHexSchema,
    policyAuthorizationEpoch: z.number().int().positive(),
    actorId: ObjectIdHexSchema,
    actorAuthorizationGeneration: z.number().int().nonnegative(),
    authorityVersion: z.number().int().nonnegative(),
    pageLifecycleDigest: Sha256HexSchema,
  })
  .strict();

/**
 * Wire form of an `AccessVector` — the evidence of exactly which authorization state a decision
 * was made under (RFC-0026). It is an internal, shared contract between the api's decision
 * service and whatever carries the vector across a boundary (the realtime token, a save, a
 * checkpoint). The realtime token carries it as an internal claim; no HTTP route references it, so it
 * never appears in the OpenAPI document.
 *
 * Two variants, discriminated by `authorityMode`. The legacy variant carries a digest of the four
 * legacy decision inputs and no policy epoch or actor generation, because none exists to invent;
 * the model variant carries the policy's epoch, the actor's generation and a digest of the Page's
 * lifecycle inputs. Both are strict: a missing field, an unknown field, an unknown `version` and an
 * unknown variant are all rejected, and every boundary compares the WHOLE vector with
 * `equalSerializedAccessVector`, so a change to any single field invalidates it.
 */
export const SerializedAccessVectorV1Schema = z.discriminatedUnion('authorityMode', [
  SerializedLegacyAccessVectorV1Schema,
  SerializedModelAccessVectorV1Schema,
]);
export type SerializedAccessVectorV1 = z.infer<typeof SerializedAccessVectorV1Schema>;

/**
 * The credential a realtime token (collab, presence, notifications) was minted with, so the connection it opens can be
 * re-checked and closed once that credential stops being valid:
 *
 *   - `web`   — a login session of the user's session generation (`authVersion`)
 *   - `pat`   — a personal access token row
 *   - `oauth` — an OAuth access token, which ends at its own `expiresAt` (seconds)
 */
export const WsCredentialRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('web'), authVersion: z.number().int().nonnegative() }).strict(),
  z.object({ kind: z.literal('pat'), tokenId: z.string().regex(/^[0-9a-f]{24}$/) }).strict(),
  z.object({ kind: z.literal('oauth'), clientId: z.string().min(1), expiresAt: z.number().int() }).strict(),
]);
export type WsCredentialRef = z.infer<typeof WsCredentialRefSchema>;

/** Same kind and every field equal. */
export function equalWsCredentialRef(a: WsCredentialRef, b: WsCredentialRef): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

/**
 * Decoded payload of the short-lived wsToken JWT. The server signs
 * this with `SECRET_TOKEN` and Hocuspocus verifies it on
 * `onAuthenticate`; both ends validate the payload shape with this schema.
 *
 *   - `userId`   — JWT subject = the connecting user's `_id`
 *   - `pageId`   — scoping the token to a single page; Hocuspocus
 *                  rejects mismatches in `onAuthenticate`
 *   - `readonly` — sticky readonly bit set when the editor cap is
 *                  exhausted or the actor may read but not edit at issue time
 *   - `epoch`    — the page's `collabLifecycleVersion` when the token was
 *                  minted. `onAuthenticate` refuses (reject-and-remint) any
 *                  token whose `epoch` doesn't equal the page's current value,
 *                  so a token minted before a rename/delete never authenticates
 *                  a load on the post-transition state.
 *   - `av`       — the whole serialized access vector the mint decision was
 *                  made under. `onAuthenticate` re-probes and compares every
 *                  component; its actor and Page must be the token's own. A
 *                  token without one (minted before the field existed) fails
 *                  this schema and is re-fetched by the client.
 *   - `cred`     — the credential the token was minted with; the connection
 *                  is closed once that credential is revoked
 *   - `iat`/`exp` — standard JWT claims (seconds since epoch);
 *                  `exp - iat` is 5 minutes
 */
export const WsTokenPayloadSchema = z
  .object({
    userId: z.string(),
    pageId: z.string(),
    readonly: z.boolean(),
    epoch: z.number().int().nonnegative(),
    av: SerializedAccessVectorV1Schema,
    cred: WsCredentialRefSchema,
    iat: z.number().int(),
    exp: z.number().int(),
  })
  .refine((payload) => payload.av.actorId === payload.userId && payload.av.pageId === payload.pageId, { message: 'access vector identity mismatch' });
export type WsTokenPayload = z.infer<typeof WsTokenPayloadSchema>;

/** Whole-vector equality: same variant and every field equal. There is no partial comparison on purpose. */
export function equalSerializedAccessVector(a: SerializedAccessVectorV1, b: SerializedAccessVectorV1): boolean {
  if (a.authorityMode !== b.authorityMode) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && left[key] === right[key]);
}

/**
 * Client → server custom message that triggers a checkpoint Revision
 * inside Hocuspocus. Phase 5 wires this into the Hocuspocus message
 * dispatcher; Phase 8 wires it to the Save button.
 *
 * `message` is the optional checkpoint message (currently unused in
 * the v2.0 UI per spec open question 1, but reserved on the wire so
 * we can light it up without a wire-format break).
 *
 * Round 2 (Decision 1): the save optimistic lock is anchored SERVER-SIDE
 * to the revision the server's Hocuspocus document was materialised from,
 * so the client no longer sends a `baseRevisionId` — the field was
 * removed. A divergence (an out-of-band save moved `currentRevision`) is
 * caught by the server's compare-and-set pointer write and surfaced as
 * `crowi:save-error` `code: 'CONFLICT'`.
 */
export const CollabSaveMessageSchema = z.object({
  kind: z.literal('crowi:save'),
  message: z.string().optional(),
});
export type CollabSaveMessage = z.infer<typeof CollabSaveMessageSchema>;

/**
 * Server → client success message after a checkpoint Revision lands.
 * Phase 5 emits this via Hocuspocus's stateless channel; Phase 8 will
 * surface `revisionId` in the Save button's success toast so users can
 * link straight to the new revision.
 */
export const CollabSaveOkSchema = z.object({
  kind: z.literal('crowi:save-ok'),
  revisionId: z.string(),
});
export type CollabSaveOk = z.infer<typeof CollabSaveOkSchema>;

/**
 * Server → client error message emitted when a Hocuspocus-side save
 * fails. The Phase 8 Save UI surfaces `message` in a toast. `code`
 * lets the client branch on retry vs surface-and-stop (e.g.
 * `'RENDERER_FAILED'` is a hard error from the RFC-0002 renderer; the
 * client should not retry). `code: 'CONFLICT'` is the
 * editor-preview-reliability server-doc-lock rejection (round 2, Decision
 * 1) — the page's live `currentRevision` diverged from the revision the
 * server doc was materialised from (an out-of-band save), so the client
 * must prompt a reload rather than retry, mirroring the HTTP
 * `PageRevisionConflictError`.
 */
export const CollabSaveErrorSchema = z.object({
  kind: z.literal('crowi:save-error'),
  code: z.string(),
  message: z.string(),
});
export type CollabSaveError = z.infer<typeof CollabSaveErrorSchema>;

/**
 * Server → client force-reload message. Emitted when the latest
 * revision's body is mutated outside the Yjs flow (admin tool,
 * legacy `/_api`, manual MongoDB edit) — Phase 6 detects this via
 * `Page.yjsState === null` in `onLoadDocument` and broadcasts the
 * message before terminating the connection.
 */
export const CollabForceReloadMessageSchema = z.object({
  kind: z.literal('crowi:force-reload'),
  reason: z.string().optional(),
});
export type CollabForceReloadMessage = z.infer<typeof CollabForceReloadMessageSchema>;

/** Most change spans one `crowi:live-edit` message carries; `total` and `last` still describe the whole change. */
export const COLLAB_LIVE_EDIT_MAX_SPANS = 50;

/**
 * Who wrote or read a page from outside the editor, as the editor shows it. The server builds it from the
 * authenticated user; `toolName` is one of a few names the server picked (never a raw client header), `null` when the
 * tool is not known. The editor derives the colour from `user.id` itself.
 */
export const CollabLiveActorSchema = z.object({
  user: z.object({
    id: z.string(),
    username: z.string(),
    name: z.string(),
    image: z.string().nullable(),
  }),
  toolName: z.string().nullable(),
  via: z.enum(['web', 'oauth', 'pat']),
});
export type CollabLiveActor = z.infer<typeof CollabLiveActorSchema>;

/**
 * Server → client: a write from outside the editor was merged into the live document. Positions are Yjs relative
 * positions (JSON), so they keep pointing at the same characters after later edits; a span whose start and end are
 * the same value marks a deletion. No text of the document is carried.
 */
export const CollabLiveEditSchema = z.object({
  kind: z.literal('crowi:live-edit'),
  actor: CollabLiveActorSchema,
  spans: z.array(z.object({ start: z.unknown(), end: z.unknown() })).max(COLLAB_LIVE_EDIT_MAX_SPANS),
  /** Where the change ends, for the name tag. */
  last: z.unknown(),
  /** How many places changed, as a person counts them. */
  total: z.number().int().nonnegative(),
});
export type CollabLiveEdit = z.infer<typeof CollabLiveEditSchema>;

/** Server → the reader's own connections only: the reader's tool read this page. */
export const CollabLiveReadSchema = z.object({
  kind: z.literal('crowi:live-read'),
  actor: CollabLiveActorSchema,
});
export type CollabLiveRead = z.infer<typeof CollabLiveReadSchema>;
