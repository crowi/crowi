/**
 * A source, a target and an accepted plan that together have every kind of step, made once per test file with the real
 * reader and providers, plus the snapshot of the database a test restores before it runs the plan.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ImportRecord } from '@crowi/import-contract';
import mongoose, { Types } from 'mongoose';
import { composeImportRunContext, createImportPlanProviders } from 'src/adapters/mongoose/import-maintenance';
import { setPageWriteBoundaryMode } from 'src/models/page-write-boundary';
import { createImportPlanTargetReader } from 'src/repository/mongoose/import-plan-target-repository';
import type { ImportRunContext, ImportRunInput } from 'src/service/import/maintenance';
import { writeImportPlan } from 'src/service/import/plan-file';
import type { ImportPlan } from 'src/service/import/plan-types';
import { planImportTarget } from 'src/service/import/target-plan';
import { loadActivationSnapshot } from 'src/service/page-access/activation-arm';
import { loadCutoverSnapshot } from 'src/service/page-access/cutover-state';
import { clearVerifiedBindingsForTests } from 'src/service/page-access/verified-bindings-cache';
import type { ImportRunWorkerInput, ImportRunWorkerReport } from 'src/test/import-run-worker';
import { linksOf } from '../../../import-contract/src/__fixtures__/sources/shared';
import { collectionOf, hexOf, joinRole, makeRole, makeUser, newId } from './authorization-fixtures';
import { membershipRecord, type PageInput, pageRecords, personRecord, ref, revisionOf, roleRecord, sealAccessBundle } from './import-access-fixtures';
import { writeMapping } from './import-plan-fixtures';
import { writeModelAuthorityState } from './import-run-project';
import { crowi, MONGO_URI } from './setup';

export const TEST_BUILD = 'import-run-test-build';
const PLAN_CONTEXT = { buildVersion: TEST_BUILD, configuredStorageDriver: 'local', configuredSearchDriver: 'mongo' } as const;

const db = () => mongoose.connection.db as NonNullable<typeof mongoose.connection.db>;
export const raw = (name: string) => db().collection(name);

/** The model authority a data import requires, as a wiki installed under it has it. */
export async function installModelAuthority(): Promise<void> {
  await writeModelAuthorityState();
  await loadActivationSnapshot(crowi);
  await loadCutoverSnapshot(crowi);
}

/** Every document of the database, and the way back to it. Indexes are not touched. */
export async function snapshotDatabase(): Promise<() => Promise<void>> {
  const names = (await db().listCollections({ type: 'collection' }).toArray()).map(({ name }) => name).filter((name) => !name.startsWith('system.'));
  const rows = new Map<string, unknown[]>();
  for (const name of names) rows.set(name, await raw(name).find({}).toArray());
  return async () => {
    for (const { name } of await db().listCollections({ type: 'collection' }).toArray()) {
      if (name.startsWith('system.')) continue;
      await raw(name).deleteMany({});
      const saved = rows.get(name);
      if (saved && saved.length > 0) await raw(name).insertMany(saved as never[]);
    }
    clearVerifiedBindingsForTests(crowi);
  };
}

export type ImportRunWorld = Readonly<{
  admin: Types.ObjectId;
  steward: Types.ObjectId;
  mappedUser: Types.ObjectId;
  mappedRole: Types.ObjectId;
}>;

/** The accounts and Roles the plan maps to, and the administrator who holds the steward Role. */
export async function createImportRunWorld(): Promise<ImportRunWorld> {
  await crowi.drainSideEffects();
  await installModelAuthority();
  const admin = (await makeUser(crowi))._id;
  const mappedUser = (await makeUser(crowi))._id;
  const steward = await makeRole(crowi, 'import-stewards');
  const mappedRole = await makeRole(crowi, 'import-mapped');
  await joinRole(crowi, steward, admin);
  await raw('rolememberships').insertOne({ roleId: steward, userId: admin, present: true, actorGeneration: 1, createdAt: new Date() });
  return { admin, steward, mappedUser, mappedRole };
}

const everyoneRead = { everyone: 'read' as const };

/** The people, Roles and memberships of the source: two of each mapped or created, three memberships. */
export function importRunPeople(): ImportRecord[] {
  return [
    personRecord('alice'),
    personRecord('bob'),
    roleRecord('team'),
    roleRecord('mapped'),
    membershipRecord('team', 'alice'),
    membershipRecord('team', 'bob'),
    membershipRecord('mapped', 'alice'),
  ];
}

/** Two source people and two source Roles brought together into one account and one Role of the wiki. */
export function importRunMerged(): ImportRecord[] {
  return [...importRunPeople(), personRecord('carol'), roleRecord('merged'), membershipRecord('merged', 'alice'), membershipRecord('merged', 'carol')];
}

/** One page with a file, under the same people. */
export function importRunWithFile(): ImportRecord[] {
  return [
    ...importRunPeople(),
    ...pageRecords([{ id: 'top', policy: { access: everyoneRead }, attachments: [{ id: 'file', policy: { access: everyoneRead } }] }]),
  ];
}

/**
 * A page with an older version and a child with access of its own: every step kind of a page without the file of the
 * whole source, for the tests that stop inside page steps.
 */
export function importRunPages(): ImportRecord[] {
  return [
    ...importRunPeople(),
    ...pageRecords([
      { id: 'top', policy: { access: everyoneRead }, past: [{ access: everyoneRead }] },
      { id: 'child', parent: 'top', pathCandidate: ['top', 'child'], policy: { access: everyoneRead } },
    ]),
  ];
}

/** Three pages: one with a file and an older version, one that inherits its parent's access, and one with its own. */
export function importRunRecords(): ImportRecord[] {
  const pages: readonly PageInput[] = [
    { id: 'top', policy: { access: everyoneRead }, past: [{ access: everyoneRead }], attachments: [{ id: 'file', policy: { access: everyoneRead } }] },
    { id: 'child', parent: 'top', pathCandidate: ['top', 'child'], policy: { access: everyoneRead } },
    { id: 'secret', policy: { access: { everyone: 'none', principals: { 'role/team': 'edit' } } } },
  ];
  const linking = revisionOf('child', 0, true, 'see [the top page](/top)');
  const links = linksOf(linking, () => ({ type: 'source', candidates: [ref('page', 'top')] })).map(({ link }) => link);
  // A revision's links follow it.
  const records = pageRecords(pages).flatMap((record) => (record.kind === 'revision' && record.ref === linking.ref ? [linking, ...links] : [record]));
  return [...importRunPeople(), ...records];
}

export type ImportRunFixture = Readonly<{
  dir: string;
  bundleDir: string;
  plan: Readonly<ImportPlan>;
  input: ImportRunInput;
  world: ImportRunWorld;
}>;

/** Seals the source and plans it against the target as it is now. */
export async function createImportRunFixture(
  world: ImportRunWorld,
  records: readonly ImportRecord[] = importRunRecords(),
  prefix = '/imported',
  dataset?: string,
  mappingFields: Parameters<typeof writeMapping>[2] = {},
): Promise<ImportRunFixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'crowi-import-run-'));
  const bundleDir = path.join(dir, 'bundle');
  const bundleDigest = await sealAccessBundle(bundleDir, { records, dataset });
  const hasPeople = records.some((record) => record.kind === 'person');
  const mapped = (kind: 'person' | 'role', ids: readonly string[]) =>
    ids.map((id) => ref(kind, id)).filter((found) => records.some((record) => record.ref === found));
  const mappingFile = await writeMapping(dir, bundleDigest, {
    prefix,
    access: { steward: hexOf(world.steward) } as never,
    ...(hasPeople
      ? {
          people: mapped('person', ['bob', 'carol']).map((person) => ({ person, userId: hexOf(world.mappedUser) })),
          roles: mapped('role', ['mapped', 'merged']).map((role) => ({ role, roleId: hexOf(world.mappedRole) })),
        }
      : { helperAuthor: undefined }),
    ...mappingFields,
  });
  const target = createImportPlanTargetReader(crowi, PLAN_CONTEXT);
  const providers = createImportPlanProviders(crowi);
  const result = await planImportTarget({ bundleDir, mappingFile, target }, providers);
  if (result.kind !== 'ready') {
    throw new Error(`${result.kind}: ${JSON.stringify('report' in result ? result.report.issues.slice(0, 8) : result)}`);
  }
  const planFile = path.join(dir, 'plan.json');
  const { planDigest } = await writeImportPlan(result.plan, planFile, bundleDir, providers);
  return { dir, bundleDir, plan: result.plan, input: { bundleDir, planFile, planDigest }, world };
}

export const removeImportRunFixture = (fixture: ImportRunFixture): Promise<void> => rm(fixture.dir, { recursive: true, force: true });

/** A context on the test's own Crowi. It closes the Page write boundary, which `reopenPageWrites` opens again. */
export const composeTestContext = (): ImportRunContext => composeImportRunContext(crowi, { ...PLAN_CONTEXT, stoppedWritersConfirmed: true });

export const reopenPageWrites = (): void => setPageWriteBoundaryMode(crowi, 'compatibility');

// ---------------------------------------------------------------------------------------------
// What a finished run stores
// ---------------------------------------------------------------------------------------------

const hex = (value: unknown): string | null => (value instanceof Types.ObjectId ? value.toHexString() : null);

/**
 * The values of the stored rows that the plan declares: ids, keys, dates, text and permissions. Times of the writes
 * themselves, leases and generated preview values are left out, so that two runs of one plan compare equal.
 */
export async function importRunStored(plan: Readonly<ImportPlan>) {
  const oid = (value: string) => new Types.ObjectId(value);
  const pageIds = plan.pages.map((page) => oid(page.pageId));
  const pages = await raw('pages')
    .find({ _id: { $in: pageIds } })
    .sort({ _id: 1 })
    .toArray();
  const revisions = await raw('revisions')
    .find({ page: { $in: pageIds } })
    .sort({ _id: 1 })
    .toArray();
  const attachments = await raw('attachments')
    .find({ page: { $in: pageIds } })
    .sort({ _id: 1 })
    .toArray();
  return {
    pages: pages.map((page) => ({
      id: hex(page._id),
      path: page.path,
      status: page.status,
      revision: hex(page.revision),
      policy: hex(page.effectiveAccessPolicyId),
      sequence: page.historySequence,
    })),
    revisions: revisions.map((revision) => ({
      id: hex(revision._id),
      body: revision.body,
      author: hex(revision.author),
      createdAt: revision.createdAt?.toISOString(),
      sequence: revision.historySequence,
    })),
    attachments: attachments.map((attachment) => ({
      id: hex(attachment._id),
      filePath: attachment.filePath,
      fileName: attachment.fileName,
      size: attachment.fileSize,
      createdAt: attachment.createdAt?.toISOString(),
    })),
  };
}

/** Rows of what the import creates, counted, so that a duplicate or a leftover shows. */
export async function importRunCounts() {
  const count = (name: string, filter: Record<string, unknown> = {}) => raw(name).countDocuments(filter);
  return {
    users: await count('users'),
    roles: await count('roles'),
    pages: await count('pages'),
    revisions: await count('revisions'),
    attachments: await count('attachments'),
    policies: await collectionOf('pageaccesspolicies').countDocuments({ scopeKey: { $ne: 'root' } }),
    memberships: await count('rolememberships', { present: true }),
    audits: await collectionOf('authorizationauditevents').countDocuments({}),
  };
}

export type ImportRunBaseline = Readonly<{
  counts: Awaited<ReturnType<typeof importRunCounts>>;
  stored: Awaited<ReturnType<typeof importRunStored>>;
}>;

export const readImportRunResult = async (fixture: ImportRunFixture): Promise<ImportRunBaseline> => ({
  counts: await importRunCounts(),
  stored: await importRunStored(fixture.plan),
});

/** What the target holds now equals what an uninterrupted run of the same plan left. */
export async function compareImportRunResult(fixture: ImportRunFixture, baseline: ImportRunBaseline): Promise<void> {
  expect(await readImportRunResult(fixture)).toEqual(baseline);
}

// ---------------------------------------------------------------------------------------------
// A run in a process of its own
// ---------------------------------------------------------------------------------------------

const API_PACKAGE_DIR = path.resolve(__dirname, '..', '..');
const WORKER = path.join(API_PACKAGE_DIR, 'src', 'test', 'import-run-worker.ts');

export type ImportRunChild = Readonly<{
  /** Resolves with the name of the point the child stopped at, or rejects if it ended first. */
  reached: Promise<string>;
  /** Resolves with what the child reported once it ended; `signal` is what ended it. */
  ended: Promise<{ report: ImportRunWorkerReport | null; code: number | null; signal: NodeJS.Signals | null }>;
  kill: (signal: NodeJS.Signals) => void;
}>;

export function spawnImportRunWorker(project: string, input: ImportRunWorkerInput): ImportRunChild {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MONGO_URI,
    CLIENT_URL: crowi.getEnv().CLIENT_URL,
    TSX_TSCONFIG_PATH: path.join(API_PACKAGE_DIR, 'tsconfig.json'),
    CROWI_IMPORT_RUN_INPUT: JSON.stringify(input),
  };
  delete env.REDIS_URL;
  delete env.DEBUG;
  const child = spawn(process.execPath, ['--import', require.resolve('tsx'), WORKER], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let report: ImportRunWorkerReport | null = null;
  let onReached: (point: string) => void = () => undefined;
  let onEarly: (error: Error) => void = () => undefined;
  const reached = new Promise<string>((resolve, reject) => {
    onReached = resolve;
    onEarly = reject;
  });
  // A test that does not wait for a point must not see an unhandled rejection.
  reached.catch(() => undefined);
  const ended = new Promise<{ report: ImportRunWorkerReport | null; code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      for (const line of stdout.split('\n').slice(0, -1)) {
        if (line.startsWith('@@reached ')) onReached(line.slice('@@reached '.length));
        if (line.startsWith('@@report ')) report = JSON.parse(line.slice('@@report '.length));
      }
    });
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.once('error', reject);
    child.once('close', (code, signal) => {
      onEarly(new Error(`import run worker ended first (${code ?? signal}): ${stderr || stdout}`));
      if (code !== 0 && signal === null) reject(new Error(`import run worker exited with ${code}: ${stderr || stdout}`));
      else resolve({ report, code, signal });
    });
  });
  return { reached, ended, kill: (signal) => void child.kill(signal) };
}
