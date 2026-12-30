/**
 * Standalone process for `repository/mongoose/import-plan-target-repository.test.ts`. It prepares the read-only import
 * context in a process whose Mongoose has no model yet, drives every method of the reader and prints one JSON line with
 * what it read and what it did: outbound connections, requests and events. The parent judges the database itself.
 *
 * `CROWI_IMPORT_WORKER_INPUT` is the JSON of `ImportReadWorkerInput`.
 */
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import mongoose from 'mongoose';
import crowiEvents from 'src/events';
import type { AllocatedIdentity } from 'src/repository/import-plan-target-repository';
import { createImportPlanTargetReader } from 'src/repository/mongoose/import-plan-target-repository';
import { prepareImportReadContext } from 'src/repository/mongoose/import-read-context';
import { roleSyncingProviderNames } from 'src/service/page-access/role-ownership';

export type ImportReadWorkerInput = Readonly<{
  projectDir: string;
  prefix: string;
  ancestorPaths: readonly string[];
  userIds: readonly string[];
  usernames: readonly string[];
  emails: readonly string[];
  roleIds: readonly string[];
  roleNames: readonly string[];
  allocated: readonly AllocatedIdentity[];
}>;

function watchNetwork(mongoPort: string): string[] {
  const outbound: string[] = [];
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const [first] = args;
    const options = (Array.isArray(first) ? first[0] : first) as { port?: unknown; path?: unknown; host?: unknown } | number;
    const port = typeof options === 'object' ? options.port : options;
    if (port !== undefined && String(port) !== mongoPort) outbound.push(`${typeof options === 'object' ? String(options.host) : ''}:${String(port)}`);
    return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof connect;
  for (const transport of [http, https]) {
    for (const name of ['request', 'get'] as const) {
      const original = transport[name] as (...a: unknown[]) => unknown;
      (transport as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        outbound.push(`${name} ${String(args[0])}`);
        return original(...args);
      };
    }
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    outbound.push(`fetch ${String(input)}`);
    return originalFetch(input, init);
  };
  return outbound;
}

/** Patches the prototype, so that what Crowi's event instances emit while the context is prepared is seen too. */
function watchEvents(): string[] {
  const events: string[] = [];
  const emit = EventEmitter.prototype.emit;
  EventEmitter.prototype.emit = function (this: EventEmitter, name: string | symbol, ...args: unknown[]) {
    const source = Object.entries(crowiEvents).find(([, Event]) => this instanceof Event);
    if (source) events.push(`${source[0]}:${String(name)}`);
    return emit.call(this, name, ...args);
  };
  return events;
}

export async function runImportReadContextWorker(input: ImportReadWorkerInput): Promise<Record<string, unknown>> {
  const modelsBefore = Object.keys(mongoose.models);
  const outbound = watchNetwork(new URL(process.env.MONGO_URI as string).port || '27017');
  const events = watchEvents();
  const fixture = () => (globalThis as { __importFixture?: unknown }).__importFixture ?? null;

  let context: Awaited<ReturnType<typeof prepareImportReadContext>>;
  try {
    context = await prepareImportReadContext({ rootDir: path.join(__dirname, '../..'), projectDir: input.projectDir, env: process.env });
  } catch (err) {
    const { code, reason, message } = err as { code?: string; reason?: string; message: string };
    return { error: { code, reason, message }, connected: mongoose.connection.readyState !== 0 };
  }

  const { crowi, configuredStorageDriver, configuredSearchDriver } = context;
  const reader = createImportPlanTargetReader(crowi, { buildVersion: 'worker-build', configuredStorageDriver, configuredSearchDriver });
  const facts = await reader.readTargetFacts(['https://target.example.com']);
  const region: string[] = [];
  for await (const occupant of reader.scanRegion(input.prefix)) region.push(occupant.path);
  const ancestors = (await reader.readAncestors(input.ancestorPaths)).map((fact) => fact.path);
  const people = await reader.readPeople(input.userIds, input.usernames, input.emails);
  const roles = await reader.readRoles(input.roleIds, input.roleNames);
  const actor = await reader.readActorRoles(input.userIds[0], input.roleIds);
  const uses: unknown[] = [];
  for await (const use of reader.readMappedRoleUses(input.roleIds[0])) uses.push(use);
  const taken = await reader.checkAllocatedIds(input.allocated);
  reader.normalizeRoleCandidate('Team');
  reader.isCreatablePath('/imported');
  reader.decodePath('/a+b');

  // Proves the watch sees these instances: without it an empty list would say nothing.
  crowi.event('Config').emit('import-worker-probe');
  const auth = crowi.getPlugins().auth.list();
  const report = {
    modelsBefore,
    auth,
    syncing: [...roleSyncingProviderNames(crowi)],
    facts,
    region,
    ancestors,
    people: people.people.map((person) => person.userId),
    roles: roles.roles.map((role) => role.roleId),
    invalidRoleIds: roles.invalidRoleIds,
    generation: actor.actor.generation,
    uses,
    taken: taken.map((identity) => identity.kind),
    fixture: fixture(),
    outbound,
    events,
  };
  await crowi.teardownForCli();
  return report;
}

if (require.main === module) {
  runImportReadContextWorker(JSON.parse(process.env.CROWI_IMPORT_WORKER_INPUT as string) as ImportReadWorkerInput).then(
    (report) => {
      process.stdout.write(`@@report ${JSON.stringify(report)}\n`);
      process.exit(0);
    },
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exit(1);
    },
  );
}
