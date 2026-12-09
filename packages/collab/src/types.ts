import type { SerializedAccessVectorV1, WsCredentialRef, WsTokenPayload } from '@crowi/api-contract';
import type { CollabCommittedSnapshot } from './models';

/**
 * Per-connection context Hocuspocus threads through every hook. Built by `onAuthenticate` after a full
 * re-authentication and fixed for the connection's lifetime: Hocuspocus spreads it into new objects (token sync,
 * hook payloads), so nothing looks it up by identity — `connectionId` is the key into the connection registry.
 *
 *   - `userId` / `pageId` — the authenticated actor and Page (`documentName`).
 *   - `readonly` — the final readonly the connection was admitted with (token, cap or edit decision); it never
 *     becomes writable in place.
 *   - `epoch` — the Page's `collabLifecycleVersion` the connection authenticated against.
 *   - `av` — the whole serialized access vector the authentication rested on.
 *   - `connectionId` — a server-minted UUID, never taken from the token, awareness or any client JSON.
 *   - `credential` — what the token was minted with; the connection closes once it is revoked.
 */
export interface CollabContext {
  userId: string;
  pageId: string;
  readonly: boolean;
  epoch: number;
  av: SerializedAccessVectorV1;
  connectionId: string;
  credential: WsCredentialRef;
}

/**
 * wsToken verify surface required by `on-authenticate`. Library
 * consumers (= the api process) build the util via
 * `createWsTokenUtil()` and pass the resulting object as-is — its
 * `verifyWsToken` method satisfies this shape structurally.
 *
 * Kept as a thin interface (not the full sign+verify pair) so test
 * fixtures and future alternate verifiers (e.g. a Phase 9 verifier
 * backed by an externally-issued JWT) can satisfy the contract
 * without minting their own signer.
 */
export interface CollabWsTokenUtil {
  verifyWsToken(token: string): WsTokenPayload | null;
}

/**
 * RFC-0003 Phase 6 — editor cap counter. The collab hooks call the
 * `tryAcquire` / `release` half on connect / disconnect; the api side
 * also calls `peek` from the wsToken issuance endpoint so a 21st client
 * gets a readonly token before the WebSocket handshake begins.
 *
 * The implementation lives in `@crowi/api/src/util/editor-cap-counter.ts`.
 * Phase 9 ships a single concrete instance into both the api wsToken
 * route and `attachCollabServer` via the shared `crowi.redis` client.
 */
export interface EditorCapCounter {
  readonly maxEditorsPerPage: number;
  peek(pageId: string): Promise<{ count: number; cap: number }>;
  tryAcquire(pageId: string, userId: string, socketId: string): Promise<{ acquired: boolean; count: number; cap: number }>;
  release(pageId: string, userId: string, socketId: string): Promise<void>;
  disconnect(): Promise<void>;
}

/**
 * No-op editor cap counter — used when the host process didn't inject
 * one (single-instance dev with REDIS_URL unset, or unit tests that
 * don't care about cap). `peek` always returns 0, `tryAcquire` always
 * succeeds, `release` / `disconnect` are silent.
 */
export const noopEditorCapCounter: EditorCapCounter = {
  maxEditorsPerPage: 20,
  async peek() {
    return { count: 0, cap: 20 };
  },
  async tryAcquire() {
    return { acquired: true, count: 0, cap: 20 };
  },
  async release() {
    /* nothing */
  },
  async disconnect() {
    /* nothing */
  },
};

/**
 * Wire-format event names for the cross-instance pageEvent fan-out.
 * Phase 9 (= this RFC-0003 same-process attach work) collapses the
 * publisher into a direct in-process `crowi.event('Page').emit(...)`,
 * so the publisher implementation is a thin adapter; the type stays
 * as the shared vocabulary for both single-instance and (future)
 * Redis-backed multi-instance deployments.
 */
export type PageEventName = 'create' | 'update' | 'delete';

/**
 * Publish surface the collab save flow uses to fan an accepted save out to api-side listeners (render cache,
 * mention dispatch, search indexing). It is handed the save's own committed snapshot, so the event describes the
 * Revision this save made and never a pointer some later save moved. Best-effort: implementations swallow errors.
 */
export interface CollabPageEventPublisher {
  publish(eventName: PageEventName, committed: CollabCommittedSnapshot): Promise<void>;
}

/**
 * No-op publisher — used as the default when `createSaveFlow` is
 * constructed without one (tests that don't care about fan-out).
 */
export const noopPageEventPublisher: CollabPageEventPublisher = {
  async publish() {
    /* drop */
  },
};
