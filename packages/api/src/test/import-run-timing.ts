/**
 * How long applying and verifying an import takes on the real adapters, run by hand (jest does not collect it):
 *
 *   MONGO_URI=mongodb://localhost:27018/ pnpm --filter @crowi/api exec tsx --tsconfig tsconfig.json \
 *     src/test/import-run-timing.ts [pages] [people] [revisions]
 *
 * The defaults are 2,000 pages, 100 people and 10,000 revisions. It installs a wiki in a database of its own, seals and
 * plans a compact source, runs `applyImport` and `verifyImport` through the maintenance composition, prints their times
 * and the peak heap, and drops the database and the files it made.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prepareImport, validateBundleCandidate } from '@crowi/import-contract';
import mongoose from 'mongoose';
import { createImportRunContext } from 'src/adapters/mongoose/import-maintenance';
import Crowi from 'src/crowi';
import { createRole } from 'src/models/role';
import { compareAndSetRoleIds, readUserAuthorizationState } from 'src/models/user-authorization-state';
import { applyImport, verifyImport } from 'src/service/import/maintenance';
import { writeImportPlan } from 'src/service/import/plan-file';
import { planImportTarget } from 'src/service/import/target-plan';
import { writeMapping } from 'src/test/import-plan-fixtures';
import { scaleImporter, watchHeap } from 'src/test/import-plan-scale';
import { makeImportRunProject, writeModelAuthorityState } from 'src/test/import-run-project';

const BUILD = 'import-run-timing';
const API_DIR = path.resolve(__dirname, '..', '..');

async function timed<T>(name: string, run: () => Promise<T>): Promise<T> {
  const started = process.hrtime.bigint();
  const result = await run();
  console.log(`${name}: ${(Number(process.hrtime.bigint() - started) / 1e9).toFixed(1)} s`);
  return result;
}

/** A wiki installed under the model authority, with the steward Role the access mapping names. */
async function installWiki(env: NodeJS.ProcessEnv): Promise<string> {
  const crowi = new Crowi(API_DIR, env);
  await crowi.init();
  await writeModelAuthorityState();
  const admin = await crowi.model('User').create({ name: 'admin', username: 'timing-admin', email: 'timing-admin@example.invalid', status: 2 });
  const created = await createRole(crowi, { displayName: 'timing stewards' });
  assert.equal(created.kind, 'created');
  if (created.kind !== 'created') throw new Error('no steward Role');
  const roleId = created.role._id;
  const state = await readUserAuthorizationState(crowi, admin._id);
  await compareAndSetRoleIds(crowi, {
    kind: 'add-only',
    operationId: new mongoose.Types.ObjectId(),
    userId: admin._id,
    expectedGeneration: state.generation,
    next: [roleId],
  });
  await mongoose.connection
    .collection('rolememberships')
    .insertOne({ roleId, userId: admin._id, present: true, actorGeneration: state.generation + 1, createdAt: new Date() });
  await crowi.teardownForCli();
  return roleId.toHexString();
}

async function main(pages: number, people: number, revisions: number): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'import-run-timing-'));
  const base = new URL(process.env.MONGO_URI ?? 'mongodb://localhost:27018/');
  base.pathname = `/import_run_timing_${process.pid}`;
  const env: NodeJS.ProcessEnv = { ...process.env, MONGO_URI: base.toString(), SECRET_TOKEN: 'import-run-timing-secret-token-0123456789' };
  delete env.REDIS_URL;
  const previous = process.cwd();
  try {
    const project = await makeImportRunProject(root);
    const bundleDir = path.join(root, 'bundle');
    const size = { pages, revisionsPerPage: Math.max(1, Math.round(revisions / pages)), topPages: Math.min(100, pages), people, roles: 10 };
    const { bundleDigest } = await timed('prepare and seal', () =>
      prepareImport({
        mode: 'new',
        dir: bundleDir,
        importer: scaleImporter(size),
        input: { kind: 'api', locator: 'https://scale.example.invalid/' },
        credentials: async () => undefined,
        validateCandidate: validateBundleCandidate,
      }),
    );
    process.chdir(project);
    const steward = await installWiki(env);
    mongoose.models = {};
    const { context, close } = await createImportRunContext({ rootDir: API_DIR, projectDir: project, env, buildVersion: BUILD, stoppedWritersConfirmed: true });
    try {
      const mappingFile = await writeMapping(root, bundleDigest, {
        access: { steward, differentHistory: 'like-page', cannotExpress: 'narrow-page' } as never,
      });
      const planned = await timed('plan', () => planImportTarget({ bundleDir, mappingFile, target: context.target }, context.providers));
      if (planned.kind !== 'ready') {
        throw new Error(`${planned.kind}: ${JSON.stringify('report' in planned ? planned.report.issues.slice(0, 5) : planned)}`);
      }
      const planFile = path.join(root, 'plan.json');
      const { planDigest } = await writeImportPlan(planned.plan, planFile, bundleDir, context.providers);
      const input = { bundleDir, planFile, planDigest };
      console.log(
        `${planned.plan.pages.length} pages, ${planned.plan.people.length} people, ${planned.plan.counts.revisionsSelected} revisions, ${planned.plan.steps.length} steps`,
      );
      const heap = watchHeap();
      const applied = await timed('applyImport', () => applyImport(input, context));
      assert.equal(applied.kind, 'written', JSON.stringify(applied));
      const verified = await timed('verifyImport', () => verifyImport(input, context));
      assert.equal(verified.kind, 'verified', JSON.stringify(verified));
      heap.report('during apply and verify');
    } finally {
      await mongoose.connection.db?.dropDatabase();
      await close();
    }
  } finally {
    process.chdir(previous);
    await rm(root, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const [pages = 2_000, people = 100, revisions = 10_000] = process.argv.slice(2).map(Number);
  main(pages, people, revisions).then(
    () => process.exit(0),
    (error) => {
      console.error(error);
      process.exit(1);
    },
  );
}
