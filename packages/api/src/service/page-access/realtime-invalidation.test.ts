import fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { beginInput, created, intentWith } from 'src/test/authorization-operation-fixtures';
import { readAuthorizationOperationPrimary } from 'src/models/authorization-operation';
import { crowi } from 'src/test/setup';
import { createAdminAuthorizationDispatcher } from './admin-operations';
import * as opsModule from './authorization-operations';
import { createDefaultAuthorizationPorts, PortNotRegisteredError, runInvalidationObligation } from './authorization-operations';
import {
  AUTHORIZATION_INVALIDATION_CHANNEL,
  AuthorizationInvalidationUnavailableError,
  createAuthorizationInvalidationPublisher,
  createAuthorizationInvalidationRuntime,
  type RecheckTarget,
  recheckTargetOf,
} from './realtime-invalidation';

/**
 * D-4: the production invalidation port and its runtime. The default port reaches whatever runtime the `crowi` of
 * the call carries; a process without one answers PortNotRegistered. The runtime maps the five durable targets to
 * connection re-checks, accepts only while ready, and rejects with one fixed error otherwise.
 */

const hex = () => new Types.ObjectId().toHexString();

function recording() {
  const calls: Array<{ attachment: 'collab' | 'presence'; target: RecheckTarget }> = [];
  return {
    calls,
    attachments: {
      collab: { recheckConnections: async (target: RecheckTarget) => void calls.push({ attachment: 'collab', target }) },
      presence: { recheckConnections: async (target: RecheckTarget) => void calls.push({ attachment: 'presence', target }) },
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** A Redis double: one shared channel bus, a subscriber per duplicate, and controllable failures. */
function fakeRedisBus() {
  const listeners = new Set<(message: string) => void>();
  const published: string[] = [];
  const make = (behaviour: { subscribe?: 'ok' | 'reject' | 'hang'; publish?: 'ok' | 'reject' | 'hang'; unsubscribe?: 'hang' } = {}) => {
    const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
    let own: ((message: string) => void) | null = null;
    const client = {
      handlers,
      duplicate: () => make(behaviour),
      on(event: string, handler: (...args: unknown[]) => void) {
        (handlers[event] ??= []).push(handler);
        return client;
      },
      emit(event: string) {
        for (const handler of handlers[event] ?? []) handler(new Error('redis://user:pw@10.1.1.1 dropped'));
      },
      connect: async () => undefined,
      subscribe: async (_channel: string, listener: (message: string) => void) => {
        if (behaviour.subscribe === 'reject') throw new Error('redis://user:pw@10.1.1.1 refused');
        if (behaviour.subscribe === 'hang') return new Promise(() => undefined);
        own = listener;
        listeners.add(listener);
      },
      unsubscribe: async () => {
        if (behaviour.unsubscribe === 'hang') return new Promise(() => undefined);
        if (own) listeners.delete(own);
      },
      quit: async () => undefined,
      publish: async (_channel: string, message: string) => {
        if (behaviour.publish === 'reject') throw new Error('redis://user:pw@10.1.1.1 broken');
        if (behaviour.publish === 'hang') return new Promise(() => undefined);
        published.push(message);
        for (const listener of [...listeners]) listener(message);
        return listeners.size;
      },
    };
    return client;
  };
  return { make, published, inject: (message: string) => listeners.forEach((listener) => listener(message)) };
}

describe('realtime invalidation runtime (D-4)', () => {
  afterEach(async () => {
    await crowi.authorizationInvalidation?.shutdown();
    crowi.authorizationInvalidation = null;
    jest.restoreAllMocks();
  });

  describe('D-4: 5variant、page/actor/all、既定portsのpublisherをadmin dispatcher・hierarchy・visibility/claimが使う、runtime無しはPortNotRegistered、runInvalidationObligationのaccepted/terminal', () => {
    it('maps a Page to its connections, an actor to theirs, and a policy, a Role or a page-transition operation to every connection', () => {
      const id = hex();
      expect(recheckTargetOf({ kind: 'page', pageId: id })).toEqual({ pageId: id });
      expect(recheckTargetOf({ kind: 'actor', userId: id })).toEqual({ userId: id });
      expect(recheckTargetOf({ kind: 'policy', policyId: id })).toBe('all');
      expect(recheckTargetOf({ kind: 'role', roleId: id })).toBe('all');
      expect(recheckTargetOf({ kind: 'page-transition-operation', operationId: id })).toBe('all');
      for (const invalid of [
        null,
        'page',
        { kind: 'page' },
        { kind: 'page', pageId: id.toUpperCase() },
        { kind: 'actor', userId: 'x' },
        { kind: 'membership', id },
      ]) {
        expect(recheckTargetOf(invalid)).toBeNull();
      }
    });

    it('registers its attachments once', () => {
      const runtime = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null });
      runtime.register({ collab: null, presence: null });
      expect(() => runtime.register({ collab: null, presence: null })).toThrow(/once/);
    });

    it('answers PortNotRegistered in a process without a runtime, and delegates to the runtime of the call’s crowi otherwise', async () => {
      const ports = createDefaultAuthorizationPorts();
      expect(crowi.authorizationInvalidation).toBeNull();
      await expect(ports.invalidationPublisher(crowi, { kind: 'page', pageId: hex() })).rejects.toBeInstanceOf(PortNotRegisteredError);

      // The port was created before the runtime existed: it still reaches it.
      const { calls, attachments } = recording();
      const runtime = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null });
      runtime.register(attachments);
      await runtime.start();
      crowi.authorizationInvalidation = runtime;
      const pageId = hex();
      await ports.invalidationPublisher(crowi, { kind: 'page', pageId });
      await settle();
      expect(calls).toContainEqual({ attachment: 'collab', target: { pageId } });

      // An unready runtime is a fixed rejection, never PortNotRegistered.
      await runtime.shutdown();
      const error = await ports.invalidationPublisher(crowi, { kind: 'page', pageId }).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(AuthorizationInvalidationUnavailableError);
      expect(error).not.toBeInstanceOf(PortNotRegisteredError);
    });

    it('is the port every dispatcher path inherits: admin, hierarchy, visibility and claim resumers, and the admin resumer fallback', () => {
      const spy = jest.spyOn(opsModule, 'createDefaultAuthorizationPorts');
      const dispatcher = createAdminAuthorizationDispatcher(crowi);
      expect(spy).toHaveBeenCalled();
      // The production publisher is the default port's own: no caller injects one.
      expect(dispatcher.ports.invalidationPublisher).toBeDefined();
      expect(dispatcher.ports.invalidationPublisher.name).not.toBe('noop');
      // Hierarchy, visibility and claim dispatch fall back to the same default ports, and no module builds its own.
      const source = (file: string) => fs.readFileSync(path.join(__dirname, file), 'utf8');
      for (const file of ['admin-operations.ts', 'hierarchy-operations.ts', 'mutation-operations.ts', 'page-transition-resumer.ts']) {
        expect({ file, fallback: /createDefaultAuthorizationPorts\(\)/.test(source(file)) }).toEqual({ file, fallback: true });
      }
      const builders = fs
        .readdirSync(__dirname)
        .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
        .filter((file) => /\b(const|let)\s+invalidationPublisher\b|\binvalidationPublisher\s*:\s*(async\b|\([^)]*\)\s*=>)/.test(source(file)));
      expect(builders).toEqual(['authorization-operations.ts']);
    });

    it('records acceptance through runInvalidationObligation and lets the operation terminate; a rejection keeps it pending', async () => {
      const { attachments } = recording();
      const runtime = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null });
      runtime.register(attachments);
      await runtime.start();
      crowi.authorizationInvalidation = runtime;
      const context = { ports: createDefaultAuthorizationPorts(), portNotRegistered: jest.fn() };

      const begun = created(
        await opsModule.beginAuthorizationOperation(crowi, beginInput({ intent: intentWith({ audit: null, invalidation: { kind: 'page', pageId: hex() } }) })),
      );
      const handle = opsModule.createOperationHandle(crowi, begun.operation, begun.token);
      expect(await runInvalidationObligation(handle, context)).toBe('done');
      expect(await readAuthorizationOperationPrimary(crowi, begun.operation._id)).toMatchObject({
        progress: { invalidation: { accepted: true, attempts: 1 } },
      });
      expect(await opsModule.completeAuthorizationOperation(crowi, begun.operation._id, begun.token, { kind: 'applied' })).toBe('succeeded');

      await runtime.shutdown();
      const failing = created(
        await opsModule.beginAuthorizationOperation(crowi, beginInput({ intent: intentWith({ audit: null, invalidation: { kind: 'actor', userId: hex() } }) })),
      );
      const failingHandle = opsModule.createOperationHandle(crowi, failing.operation, failing.token);
      expect(await runInvalidationObligation(failingHandle, context)).toBe('pending');
      expect(await readAuthorizationOperationPrimary(crowi, failing.operation._id)).toMatchObject({
        state: 'pending',
        progress: { invalidation: { accepted: false, attempts: 1, lastFailureCode: 'publish-failed' } },
      });
      expect(await opsModule.completeAuthorizationOperation(crowi, failing.operation._id, failing.token, { kind: 'applied' })).toBe('obligations-pending');
      expect(context.portNotRegistered).not.toHaveBeenCalled();
    });

    it('the publisher captures nothing at creation', async () => {
      const publisher = createAuthorizationInvalidationPublisher();
      await expect(publisher(crowi, { kind: 'page', pageId: hex() })).rejects.toBeInstanceOf(AuthorizationInvalidationUnavailableError);
      const runtime = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null });
      runtime.register(recording().attachments);
      await runtime.start();
      crowi.authorizationInvalidation = runtime;
      await expect(publisher(crowi, { kind: 'page', pageId: hex() })).resolves.toBeUndefined();
    });
  });

  describe('D-4: local mode、configured null、subscribe失敗、publish timeout/応答喪失、再購読、duplicate/origin/上限、stop', () => {
    it('delivers each target to both attachments in local mode', async () => {
      const { calls, attachments } = recording();
      const runtime = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null });
      runtime.register(attachments);
      await runtime.start();
      expect(runtime).toMatchObject({ ready: true, mode: 'local' });
      const pageId = hex();
      const userId = hex();
      await runtime.publish({ kind: 'page', pageId });
      await runtime.publish({ kind: 'actor', userId });
      await runtime.publish({ kind: 'role', roleId: hex() });
      await settle();
      expect(calls).toEqual(
        expect.arrayContaining([
          { attachment: 'collab', target: { pageId } },
          { attachment: 'presence', target: { pageId } },
          { attachment: 'collab', target: { userId } },
          { attachment: 'presence', target: 'all' },
        ]),
      );
      await runtime.shutdown();
    });

    it('is not ready before it starts, and rejects every publish once shut down; shutdown is idempotent', async () => {
      const runtime = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null });
      await expect(runtime.publish({ kind: 'page', pageId: hex() })).rejects.toBeInstanceOf(AuthorizationInvalidationUnavailableError);
      await runtime.start();
      await runtime.shutdown();
      await runtime.shutdown();
      expect(runtime.ready).toBe(false);
      await expect(runtime.publish({ kind: 'page', pageId: hex() })).rejects.toBeInstanceOf(AuthorizationInvalidationUnavailableError);
    });

    it('shuts down while Redis is away: the unsubscribe queued for its return is not waited for', async () => {
      const runtime = createAuthorizationInvalidationRuntime({ redis: fakeRedisBus().make({ unsubscribe: 'hang' }), redisUrl: 'redis://configured' });
      runtime.register(recording().attachments);
      await runtime.start();
      expect(runtime.ready).toBe(true);
      await runtime.shutdown();
      expect(runtime.ready).toBe(false);
    });

    it('stays unready when Redis is configured but the client is missing, the subscription fails or times out — never a local success', async () => {
      const bus = fakeRedisBus();
      for (const crowiLike of [
        { redis: null, redisUrl: 'redis://configured' },
        { redis: bus.make({ subscribe: 'reject' }), redisUrl: 'redis://configured' },
        { redis: bus.make({ subscribe: 'hang' }), redisUrl: 'redis://configured' },
      ]) {
        const runtime = createAuthorizationInvalidationRuntime(crowiLike, { subscribeTimeoutMs: 30 });
        runtime.register(recording().attachments);
        await runtime.start();
        expect(runtime).toMatchObject({ ready: false, mode: 'redis' });
        await expect(runtime.publish({ kind: 'page', pageId: hex() })).rejects.toBeInstanceOf(AuthorizationInvalidationUnavailableError);
        await runtime.shutdown();
      }
    });

    it('rejects a publish that failed, timed out or found the local queue full, with the same fixed error', async () => {
      const bus = fakeRedisBus();
      for (const [crowiLike, options] of [
        [{ redis: bus.make({ publish: 'reject' }), redisUrl: 'redis://configured' }, {}],
        [{ redis: bus.make({ publish: 'hang' }), redisUrl: 'redis://configured' }, { publishTimeoutMs: 30 }],
        [{ redis: null, redisUrl: null }, { queueLimit: 0 }],
      ] as const) {
        const runtime = createAuthorizationInvalidationRuntime(crowiLike, options);
        runtime.register(recording().attachments);
        await runtime.start();
        expect(runtime.ready).toBe(true);
        const error = await runtime.publish({ kind: 'page', pageId: hex() }).catch((err: unknown) => err);
        expect(error).toBeInstanceOf(AuthorizationInvalidationUnavailableError);
        expect(String((error as Error).message)).not.toMatch(/redis:|10\.1\.1\.1|pw/);
        await runtime.shutdown();
      }
    });

    it('drops to unready when the subscriber connection is lost and is ready again once it is back', async () => {
      const bus = fakeRedisBus();
      const primary = bus.make();
      const subscribers: ReturnType<typeof bus.make>[] = [];
      primary.duplicate = () => {
        const sub = bus.make();
        subscribers.push(sub);
        return sub;
      };
      const runtime = createAuthorizationInvalidationRuntime({ redis: primary, redisUrl: 'redis://configured' });
      runtime.register(recording().attachments);
      await runtime.start();
      expect(runtime.ready).toBe(true);
      subscribers[0].emit('end');
      expect(runtime.ready).toBe(false);
      await expect(runtime.publish({ kind: 'page', pageId: hex() })).rejects.toBeInstanceOf(AuthorizationInvalidationUnavailableError);
      subscribers[0].emit('ready');
      expect(runtime.ready).toBe(true);
      await runtime.shutdown();
    });

    it('publishes exactly { version, eventId, originId, target }, suppresses its own echo, and dedupes a repeated event id', async () => {
      const bus = fakeRedisBus();
      const a = recording();
      const runtime = createAuthorizationInvalidationRuntime({ redis: bus.make(), redisUrl: 'redis://configured' });
      runtime.register(a.attachments);
      await runtime.start();
      const pageId = hex();
      await runtime.publish({ kind: 'page', pageId });
      await settle();
      const sent = JSON.parse(bus.published[0]);
      expect(Object.keys(sent).sort()).toEqual(['eventId', 'originId', 'target', 'version']);
      expect(sent).toMatchObject({ version: 1, target: { kind: 'page', pageId } });
      // The local delivery happened once: the echo of its own publish was suppressed.
      expect(a.calls.filter((call) => call.attachment === 'collab')).toEqual([{ attachment: 'collab', target: { pageId } }]);

      // Another replica's event is delivered once, however many times it arrives.
      a.calls.length = 0;
      const remote = JSON.stringify({ version: 1, eventId: randomUUID(), originId: randomUUID(), target: { kind: 'actor', userId: pageId } });
      bus.inject(remote);
      bus.inject(remote);
      // Malformed messages are ignored.
      bus.inject('not json');
      bus.inject(JSON.stringify({ version: 2, eventId: randomUUID(), originId: randomUUID(), target: { kind: 'page', pageId } }));
      bus.inject(JSON.stringify({ version: 1, eventId: 'x', originId: randomUUID(), target: { kind: 'page', pageId } }));
      await settle();
      expect(a.calls.filter((call) => call.attachment === 'collab')).toEqual([{ attachment: 'collab', target: { userId: pageId } }]);
      expect(AUTHORIZATION_INVALIDATION_CHANNEL).toBe('crowi:authorization:invalidate:v1');
      await runtime.shutdown();
    });

    it('publishes the target in its durable shape with extra fields stripped, and another replica still receives it', async () => {
      const bus = fakeRedisBus();
      const a = recording();
      const b = recording();
      const replicaA = createAuthorizationInvalidationRuntime({ redis: bus.make(), redisUrl: 'redis://configured' });
      const replicaB = createAuthorizationInvalidationRuntime({ redis: bus.make(), redisUrl: 'redis://configured' });
      replicaA.register(a.attachments);
      replicaB.register(b.attachments);
      await Promise.all([replicaA.start(), replicaB.start()]);
      const pageId = hex();
      const roleId = hex();
      await replicaA.publish({ kind: 'page', pageId, body: 'secret text', userId: hex() });
      await replicaA.publish({ kind: 'role', roleId, pageId });
      await settle();
      expect(bus.published.map((message) => JSON.parse(message).target)).toEqual([
        { kind: 'page', pageId },
        { kind: 'role', roleId },
      ]);
      expect(b.calls.filter((call) => call.attachment === 'collab')).toEqual([
        { attachment: 'collab', target: { pageId } },
        { attachment: 'collab', target: 'all' },
      ]);
      await Promise.all([replicaA.shutdown(), replicaB.shutdown()]);
    });

    it('treats an accepted PUBLISH with no subscriber as accepted: no subscriber count is waited for', async () => {
      const bus = fakeRedisBus();
      const primary = bus.make();
      primary.publish = async () => 0;
      const runtime = createAuthorizationInvalidationRuntime({ redis: primary, redisUrl: 'redis://configured' });
      runtime.register(recording().attachments);
      await runtime.start();
      await expect(runtime.publish({ kind: 'page', pageId: hex() })).resolves.toBeUndefined();
      await runtime.shutdown();
    });

    it('re-checks every connection on its own tick', async () => {
      const { calls, attachments } = recording();
      const runtime = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null }, { tickMs: 20 });
      runtime.register(attachments);
      await runtime.start();
      await new Promise((resolve) => setTimeout(resolve, 70));
      await runtime.shutdown();
      expect(calls.filter((call) => call.target === 'all').length).toBeGreaterThanOrEqual(2);
      const after = calls.length;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls.length).toBe(after);
    });

    it('bounds concurrent deliveries at the configured limit', async () => {
      let running = 0;
      let peak = 0;
      const slow = {
        recheckConnections: async () => {
          running += 1;
          peak = Math.max(peak, running);
          await new Promise((resolve) => setTimeout(resolve, 10));
          running -= 1;
        },
      };
      const runtime = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null }, { concurrency: 3 });
      runtime.register({ collab: slow, presence: null });
      await runtime.start();
      await Promise.all(Array.from({ length: 10 }, () => runtime.publish({ kind: 'page', pageId: hex() })));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(peak).toBe(3);
      await runtime.shutdown();
    });
  });
});
