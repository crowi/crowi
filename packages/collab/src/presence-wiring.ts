import type { onDisconnectPayload } from '@hocuspocus/server';
import { noopPresenceHooks, type PresenceHooks } from './presence';
import type { CollabContext } from './types';

/**
 * RFC-0005 — collab → presence wiring helpers, kept free of any `@hocuspocus/server` runtime import so the collab
 * Jest suite can test them directly. Presence calls are fire-and-forget: a presence failure never blocks or breaks a
 * collab connection.
 *
 * The editing signal is keyed by the connection's server id, so two tabs of one user (or two sessions multiplexed
 * on one socket) are distinct, and closing one never clears the other.
 */

/**
 * Mark the connection as editing once it is connected — after its document loaded, never during authentication, so a
 * connection whose load fails never shows up as an editor.
 */
export function markEditingOnConnected(presence: PresenceHooks = noopPresenceHooks): (payload: { context: CollabContext }) => Promise<void> {
  return async ({ context }) => {
    if (!context?.connectionId) return;
    void presence.markEditing(context.pageId, context.userId, context.connectionId).catch((err: unknown) => {
      console.warn('[crowi:collab] presence.markEditing failed (non-blocking):', (err as Error).message);
    });
  };
}

/**
 * Wrap an `onAuthenticate` hook for hosts that still compose it with presence. It no longer marks anything: marking
 * moved to `connected` so authentication never creates a phantom editor.
 */
export function wrapOnAuthenticateWithPresence<P>(
  baseOnAuthenticate: (payload: P) => Promise<CollabContext>,
  _presence: PresenceHooks = noopPresenceHooks,
): (payload: P) => Promise<CollabContext> {
  return (payload: P) => baseOnAuthenticate(payload);
}

/**
 * Wrap an `onDisconnect` hook so `presence.unmarkEditing` fires once the base hook completes. A connection that never
 * authenticated has no context, and so no editing flag to clear.
 */
export function wrapOnDisconnectWithPresence(
  baseOnDisconnect: (payload: onDisconnectPayload<CollabContext>) => Promise<void>,
  presence: PresenceHooks = noopPresenceHooks,
): (payload: onDisconnectPayload<CollabContext>) => Promise<void> {
  return async (payload: onDisconnectPayload<CollabContext>): Promise<void> => {
    await baseOnDisconnect(payload);
    const ctx = payload.context;
    if (ctx?.connectionId) {
      void presence.unmarkEditing(ctx.pageId, ctx.userId, ctx.connectionId).catch((err: unknown) => {
        console.warn('[crowi:collab] presence.unmarkEditing failed (non-blocking):', (err as Error).message);
      });
    }
  };
}
