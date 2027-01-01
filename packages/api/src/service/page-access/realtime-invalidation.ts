import { randomUUID } from 'node:crypto';
import Debug from 'debug';
import type Crowi from 'src/crowi';
import { createLogger } from 'src/util/logger';
import { duplicateWithErrorHandler } from 'src/util/redis-opts';
import type { InvalidationPublisher } from './authorization-operation-types';
import type { InvalidationTarget } from './authorization-operations';

const debug = Debug('crowi:authorization:invalidation');
const logger = createLogger('crowi:authorization:invalidation');

/**
 * The production delivery of authorization invalidations to live realtime connections (collab and presence).
 *
 * An operation that changed who may read or edit records an invalidation obligation; the operation layer calls the
 * publisher, records whether it was accepted, and the sweep re-delivers what was not. This runtime is the other half:
 * it accepts a target, delivers it to this process's attachments and — when Redis is configured — publishes it on one
 * channel every replica subscribes to. Delivery only makes the re-check earlier: a 15-second tick re-checks every
 * connection regardless, so a lost notification still converges.
 *
 * Accepted means queued locally by a ready runtime and, with Redis, answered by PUBLISH. Neither the number of
 * subscribers nor any replica's or client's acknowledgement is waited for. A runtime that is not ready (not started,
 * Redis configured but unreachable, shut down), a full queue, or a publish that failed or timed out rejects with a fixed
 * error: the operation then stays pending and the sweep tries again. Nothing about the Redis URL or a driver error
 * reaches a log.
 */

export const AUTHORIZATION_INVALIDATION_CHANNEL = 'crowi:authorization:invalidate:v1';

export type RecheckTarget = { pageId: string } | { userId: string } | 'all';

export interface RealtimeRecheckable {
  recheckConnections(target: RecheckTarget): Promise<void>;
}

/** The runtime cannot accept an invalidation now. Fixed message, no cause. */
export class AuthorizationInvalidationUnavailableError extends Error {
  readonly code = 'authorization-invalidation-unavailable';

  constructor() {
    super('authorization invalidation unavailable');
    this.name = 'AuthorizationInvalidationUnavailableError';
  }
}

/** The node-redis subscriber surface the runtime uses. */
interface InvalidationRedisClient {
  duplicate(): this;
  connect(): Promise<unknown>;
  subscribe(channel: string, listener: (message: string) => void): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  publish(channel: string, message: string): Promise<unknown>;
  quit?(): Promise<unknown>;
  disconnect?(): Promise<unknown>;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'ready', listener: () => void): unknown;
  on(event: 'end', listener: () => void): unknown;
}

export interface AuthorizationInvalidationRuntime {
  /** Register the two attachments, once, before the api listens. */
  register(attachments: { collab: RealtimeRecheckable | null; presence: RealtimeRecheckable | null }): void;
  /** Start the tick and, with Redis configured, the subscriber. Ready once it can accept invalidations. */
  start(): Promise<void>;
  /** Accept one durable invalidation target. Rejects with `AuthorizationInvalidationUnavailableError`. */
  publish(target: unknown): Promise<void>;
  /** Stop the tick, refuse new publishes, drop the subscriber and the queue. Idempotent. */
  shutdown(): Promise<void>;
  readonly ready: boolean;
  readonly mode: 'local' | 'redis';
}

export interface AuthorizationInvalidationRuntimeOptions {
  tickMs?: number;
  publishTimeoutMs?: number;
  subscribeTimeoutMs?: number;
  queueLimit?: number;
  dedupLimit?: number;
  dedupTtlMs?: number;
  concurrency?: number;
}

const DEFAULTS = {
  tickMs: 15_000,
  publishTimeoutMs: 5_000,
  subscribeTimeoutMs: 5_000,
  queueLimit: 1024,
  dedupLimit: 4096,
  dedupTtlMs: 5 * 60_000,
  concurrency: 32,
} as const;

const OBJECT_ID_HEX = /^[0-9a-f]{24}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The durable target in its canonical shape, `{ kind, <its one id> }`: anything else on the input is dropped. */
function invalidationTargetOf(target: unknown): InvalidationTarget | null {
  if (!isRecord(target)) return null;
  const id = (key: string): string | null => (typeof target[key] === 'string' && OBJECT_ID_HEX.test(target[key] as string) ? (target[key] as string) : null);
  switch (target.kind) {
    case 'page': {
      const pageId = id('pageId');
      return pageId ? { kind: 'page', pageId } : null;
    }
    case 'actor': {
      const userId = id('userId');
      return userId ? { kind: 'actor', userId } : null;
    }
    case 'policy': {
      const policyId = id('policyId');
      return policyId ? { kind: 'policy', policyId } : null;
    }
    case 'role': {
      const roleId = id('roleId');
      return roleId ? { kind: 'role', roleId } : null;
    }
    case 'page-transition-operation': {
      const operationId = id('operationId');
      return operationId ? { kind: 'page-transition-operation', operationId } : null;
    }
    default:
      return null;
  }
}

const recheckOf = (target: InvalidationTarget): RecheckTarget => {
  if (target.kind === 'page') return { pageId: target.pageId };
  if (target.kind === 'actor') return { userId: target.userId };
  return 'all';
};

/**
 * Map a durable invalidation target to the connections it touches. A Page names its connections, an actor theirs; a
 * policy, a Role or a page-transition operation re-checks every connection, so a deleted membership or a vanished
 * marker can never hide a target. Anything that is not exactly one of the five shapes is refused.
 */
export function recheckTargetOf(target: unknown): RecheckTarget | null {
  const canonical = invalidationTargetOf(target);
  return canonical ? recheckOf(canonical) : null;
}

/** How long `shutdown` waits for Redis. The live documents are stored after it, inside the same shutdown grace. */
const REDIS_RELEASE_LIMIT_MS = 500;

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AuthorizationInvalidationUnavailableError()), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        reject(new AuthorizationInvalidationUnavailableError());
      },
    );
  });

export function createAuthorizationInvalidationRuntime(
  crowi: Pick<Crowi, 'redis' | 'redisUrl'>,
  options: AuthorizationInvalidationRuntimeOptions = {},
): AuthorizationInvalidationRuntime {
  const settings = { ...DEFAULTS, ...options };
  const mode: 'local' | 'redis' = crowi.redisUrl ? 'redis' : 'local';
  const originId = randomUUID();
  let attachments: { collab: RealtimeRecheckable | null; presence: RealtimeRecheckable | null } | null = null;
  let ready = false;
  let started = false;
  let stopped = false;
  let subscriber: InvalidationRedisClient | null = null;
  let subscribed = false;
  let tick: ReturnType<typeof setInterval> | null = null;

  const queue: RecheckTarget[] = [];
  let running = 0;
  const seen = new Map<string, number>();

  const unavailable = (): void => {
    if (ready) logger.warn('authorization-invalidation-unavailable', { mode });
    ready = false;
  };

  async function deliver(target: RecheckTarget): Promise<void> {
    const targets = attachments ? [attachments.collab, attachments.presence] : [];
    await Promise.all(
      targets.map(async (attachment) => {
        if (!attachment) return;
        try {
          await attachment.recheckConnections(target);
        } catch {
          debug('a re-check failed; the tick converges it');
        }
      }),
    );
  }

  function pump(): void {
    while (running < settings.concurrency && queue.length > 0 && !stopped) {
      const target = queue.shift() as RecheckTarget;
      running += 1;
      void deliver(target).finally(() => {
        running -= 1;
        pump();
      });
    }
  }

  /** Queue a local delivery; `false` when the queue is full. */
  function enqueue(target: RecheckTarget): boolean {
    if (queue.length >= settings.queueLimit) return false;
    queue.push(target);
    pump();
    return true;
  }

  /** Remember an event id; `false` when it was already seen within the window. */
  function firstSighting(eventId: string): boolean {
    const now = Date.now();
    for (const [id, at] of seen) {
      if (now - at > settings.dedupTtlMs) seen.delete(id);
      else break;
    }
    if (seen.has(eventId)) return false;
    seen.set(eventId, now);
    while (seen.size > settings.dedupLimit) {
      const oldest = seen.keys().next().value as string;
      seen.delete(oldest);
    }
    return true;
  }

  function onMessage(raw: string): void {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(message) || message.version !== 1) return;
    const { eventId, originId: from } = message;
    if (typeof eventId !== 'string' || !UUID.test(eventId) || typeof from !== 'string' || !UUID.test(from)) return;
    if (from === originId) return;
    const target = recheckTargetOf(message.target);
    if (!target || !firstSighting(eventId)) return;
    if (!enqueue(target)) debug('local queue full; the tick converges the dropped delivery');
  }

  async function connectSubscriber(): Promise<void> {
    const primary = crowi.redis as InvalidationRedisClient | null;
    if (!primary) {
      unavailable();
      logger.warn('authorization-invalidation-unavailable', { mode, reason: 'redis-client-missing' });
      return;
    }
    let client: InvalidationRedisClient;
    try {
      client = duplicateWithErrorHandler(primary, 'authorization invalidation subscriber', { redactErrors: true });
    } catch {
      logger.warn('authorization-invalidation-unavailable', { mode, reason: 'subscriber-create-failed' });
      return;
    }
    subscriber = client;
    client.on('error', () => {
      unavailable();
    });
    client.on('end', () => {
      unavailable();
    });
    client.on('ready', () => {
      // node-redis re-subscribes its channels when it reconnects; ready again once the subscription is known.
      if (subscribed && !stopped) ready = true;
    });
    try {
      await withTimeout(
        (async () => {
          await client.connect();
          await client.subscribe(AUTHORIZATION_INVALIDATION_CHANNEL, onMessage);
        })(),
        settings.subscribeTimeoutMs,
      );
      subscribed = true;
      if (!stopped) ready = true;
    } catch {
      logger.warn('authorization-invalidation-unavailable', { mode, reason: 'subscribe-failed' });
      ready = false;
    }
  }

  return {
    get ready() {
      return ready && !stopped;
    },
    mode,
    register(input) {
      if (attachments) throw new Error('authorization invalidation runtime: attachments are registered once');
      attachments = { collab: input.collab, presence: input.presence };
    },
    async start() {
      if (started || stopped) return;
      started = true;
      tick = setInterval(() => {
        if (!stopped) void deliver('all');
      }, settings.tickMs);
      tick.unref?.();
      if (mode === 'local') {
        ready = true;
        return;
      }
      await connectSubscriber();
    },
    async publish(target) {
      if (!ready || stopped) throw new AuthorizationInvalidationUnavailableError();
      const canonical = invalidationTargetOf(target);
      if (!canonical) throw new AuthorizationInvalidationUnavailableError();
      if (!enqueue(recheckOf(canonical))) throw new AuthorizationInvalidationUnavailableError();
      if (mode === 'local') return;
      const primary = crowi.redis as InvalidationRedisClient | null;
      if (!primary) throw new AuthorizationInvalidationUnavailableError();
      // Every replica runs the channel message through recheckTargetOf, which reads the durable shape, not a RecheckTarget.
      const message = JSON.stringify({ version: 1, eventId: randomUUID(), originId, target: canonical });
      await withTimeout(primary.publish(AUTHORIZATION_INVALIDATION_CHANNEL, message), settings.publishTimeoutMs);
    },
    async shutdown() {
      if (stopped) return;
      if (tick) clearInterval(tick);
      tick = null;
      stopped = true;
      ready = false;
      const client = subscriber;
      subscriber = null;
      if (client) {
        const release = async () => {
          try {
            if (subscribed) await client.unsubscribe(AUTHORIZATION_INVALIDATION_CHANNEL);
          } catch {
            // The connection is going away anyway.
          }
          await (client.quit?.() ?? client.disconnect?.());
        };
        // While Redis is away the client queues these for its return and never settles.
        await withTimeout(release(), REDIS_RELEASE_LIMIT_MS).catch(() => undefined);
      }
      queue.length = 0;
    },
  };
}

/**
 * The production invalidation publisher. It captures nothing: each call reads the runtime of the `crowi` it is given,
 * so a publisher created before the boot attached the runtime still reaches it. A process without a runtime never
 * reaches here — the default port answers for it.
 */
export function createAuthorizationInvalidationPublisher(): InvalidationPublisher {
  return async (crowi, target) => {
    const runtime = (crowi as { authorizationInvalidation?: AuthorizationInvalidationRuntime | null }).authorizationInvalidation ?? null;
    if (!runtime) throw new AuthorizationInvalidationUnavailableError();
    await runtime.publish(target);
  };
}
