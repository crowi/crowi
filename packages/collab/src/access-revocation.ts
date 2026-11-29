import Debug from 'debug';
import type { CollabPageAccessCheck } from './types';

const debug = Debug('crowi:collab:access-revocation');

/**
 * A grant change can take a page away from someone who has it open in the
 * editor. Their WebSocket was authenticated against the old grant, and
 * Hocuspocus never re-authenticates an open connection, so it would keep
 * accepting their edits and keep sending them everyone else's. This closes
 * exactly those connections; users who still have access stay connected,
 * with their unsaved work.
 *
 * Two triggers:
 *   - `revokeLostAccess(pageId)` right after a grant change commits, for the
 *     connections in this process;
 *   - a periodic sweep of every live document, which reaches what the first
 *     cannot: a connection held on another api replica, and one whose
 *     handshake read the old grant but attached after the immediate sweep.
 *     Its interval bounds how long either can last.
 */

/** Mirrors `@hocuspocus/common`'s `Forbidden` close event. */
export const FORBIDDEN_CLOSE_EVENT = { code: 4403, reason: 'Forbidden' };

export const DEFAULT_ACCESS_SWEEP_INTERVAL_MS = 10_000;

export interface AccessRevokerConnection {
  context: unknown;
  close(event?: { code: number; reason: string }): void;
}

interface AccessRevokerDocument {
  getConnections(): AccessRevokerConnection[];
}

export interface AccessRevokerInstance {
  documents: {
    get(documentName: string): AccessRevokerDocument | undefined;
    keys(): Iterable<string>;
  };
}

export interface PageAccessRevoker {
  /** Never rejects: a failure must not reach the grant write that triggered it. */
  revokeLostAccess(pageId: string): Promise<void>;
  /** Start the periodic sweep. Idempotent. */
  start(): void;
  stop(): void;
}

export interface CreatePageAccessRevokerOptions {
  instance: AccessRevokerInstance;
  canAccessPage: CollabPageAccessCheck;
  sweepIntervalMs?: number;
  /** Defaults to an `unref`'d `setInterval`; returns the canceller. */
  every?: (fn: () => void, ms: number) => () => void;
}

const userIdOf = (context: unknown): string | null => {
  const userId = (context as { userId?: unknown } | null | undefined)?.userId;
  return typeof userId === 'string' && userId.length > 0 ? userId : null;
};

const defaultEvery = (fn: () => void, ms: number): (() => void) => {
  const timer = setInterval(fn, ms);
  if (typeof timer === 'object' && timer && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref();
  }
  return () => clearInterval(timer);
};

export function createPageAccessRevoker(opts: CreatePageAccessRevokerOptions): PageAccessRevoker {
  const { instance, canAccessPage } = opts;
  const sweepIntervalMs = opts.sweepIntervalMs ?? DEFAULT_ACCESS_SWEEP_INTERVAL_MS;
  const every = opts.every ?? defaultEvery;
  let cancel: (() => void) | null = null;
  let sweepingAll = false;

  const sweep = async (pageId: string): Promise<void> => {
    const doc = instance.documents.get(pageId);
    if (!doc) return;
    const decisions = new Map<string, Promise<boolean>>();
    const allowed = (userId: string): Promise<boolean> => {
      let decision = decisions.get(userId);
      if (!decision) {
        // Fail closed: a connection we cannot vouch for is dropped. The client
        // reconnects, and the handshake decides afresh.
        decision = canAccessPage(pageId, userId).catch(() => false);
        decisions.set(userId, decision);
      }
      return decision;
    };
    for (const connection of doc.getConnections()) {
      const userId = userIdOf(connection.context);
      if (userId !== null && (await allowed(userId))) continue;
      debug('closing connection of user %s on page %s: access lost', userId, pageId);
      try {
        connection.close(FORBIDDEN_CLOSE_EVENT);
      } catch (err) {
        console.warn(`[crowi:collab] access revocation: close failed for page ${pageId}:`, (err as Error).message);
      }
    }
  };

  const safeSweep = async (pageId: string): Promise<void> => {
    try {
      await sweep(pageId);
    } catch (err) {
      console.warn(`[crowi:collab] access revocation failed for page ${pageId}:`, (err as Error).message);
    }
  };

  const sweepAll = async (): Promise<void> => {
    // A slow pass must not pile up behind itself.
    if (sweepingAll) return;
    sweepingAll = true;
    try {
      for (const pageId of [...instance.documents.keys()]) {
        await safeSweep(pageId);
      }
    } finally {
      sweepingAll = false;
    }
  };

  return {
    revokeLostAccess: safeSweep,
    start() {
      if (cancel) return;
      cancel = every(() => {
        void sweepAll();
      }, sweepIntervalMs);
    },
    stop() {
      cancel?.();
      cancel = null;
    },
  };
}
