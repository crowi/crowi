/**
 * Stops an in-process run at one point the way a dead process stops: from that point on every port call fails too, so
 * nothing later is written and the claim stays. The test then frees the claim and resumes.
 */
import mongoose from 'mongoose';
import type { ImportRunSession } from 'src/service/import/import-run-steps';
import { applyImport, type ImportRunContext, verifyImport } from 'src/service/import/maintenance';
import type { ImportPlan, StepKind } from 'src/service/import/plan-types';
import { expireLeases } from './import-page-helpers';
import {
  compareImportRunResult,
  composeTestContext,
  createImportRunFixture,
  createImportRunWorld,
  type ImportRunBaseline,
  type ImportRunFixture,
  importRunPages,
  raw,
  readImportRunResult,
  removeImportRunFixture,
  reopenPageWrites,
  snapshotDatabase,
} from './import-run-fixture';
import { PORT_FIELDS } from './import-run-worker';

export type Point =
  /** Before the step runs, after it succeeded but before the progress, after the progress. */
  | Readonly<{ at: 'before-step' | 'after-step' | 'recorded'; index: number }>
  /** Partway through the read-back of a verification step. */
  | Readonly<{ at: 'inside'; index: number }>
  /** Around one method of a port of the session. */
  | Readonly<{ at: 'port'; port: 'attachment' | 'pages' | 'history' | 'people'; method: string; when: 'before' | 'after'; index?: number }>
  /** Around a driver write made inside a port's own operation. */
  | Readonly<{ at: 'write'; collection: string; method: string; when: 'before' | 'after'; index: number }>
  | Readonly<{ at: 'mark-writing'; when: 'before' | 'after' }>;

type Port = Record<string, unknown>;

export const stepIndexOf = (plan: Readonly<ImportPlan>, kind: StepKind, nth = 0): number => {
  const step = plan.steps.filter((found) => found.kind === kind)[nth];
  if (!step) throw new Error(`no ${kind} step`);
  return step.index;
};

export function injectFault(context: ImportRunContext, point: Point) {
  let dead = false;
  let completed = 0;
  let claimsAt = 0;
  let claims = 0;
  const spies: jest.SpyInstance[] = [];
  const die = (): never => {
    dead = true;
    throw new Error('injected stop');
  };
  const alive = () => {
    if (dead) throw new Error('the process is gone');
  };

  /** Every method fails once dead; `hook` may stop around a call. */
  const guarded = <T>(port: T, hook?: (method: string, call: () => Promise<unknown>) => Promise<unknown>): T => {
    const source = port as unknown as Port;
    const wrapped: Port = { ...source };
    for (const [name, value] of Object.entries(source)) {
      // The one generator of the ports is left as it is: it only reads.
      if (typeof value !== 'function' || name === 'readMappedRoleUses') continue;
      wrapped[name] = async (...args: unknown[]) => {
        alive();
        const call = () => (value as (...a: unknown[]) => Promise<unknown>).apply(source, args);
        return hook ? hook(name, call) : call();
      };
    }
    return wrapped as unknown as T;
  };

  const runs = guarded(context.runs, async (method, call) => {
    if (method === 'markWriting' && point.at === 'mark-writing') {
      if (point.when === 'before') die();
      await call();
      return die();
    }
    if ((method === 'advance' || method === 'finish') && (point.at === 'after-step' || point.at === 'recorded') && completed === point.index) {
      if (point.at === 'recorded') await call();
      return die();
    }
    const result = await call();
    if (method === 'assertClaim') {
      completed = (result as { completedSteps: number }).completedSteps;
      // The first read is the one that acquiring the claim makes.
      claims++;
      if (claims > 1 && (point.at === 'before-step' || point.at === 'inside') && completed === point.index) {
        claimsAt++;
        if (claimsAt === (point.at === 'inside' ? 3 : 1)) return die();
      }
    }
    return result;
  });

  const wrappedContext: ImportRunContext = {
    ...context,
    runs,
    async openSession(plan, bundle, assertClaim, stopSignal): Promise<ImportRunSession> {
      const session = await context.openSession(plan, bundle, assertClaim, stopSignal);
      const authorityInput = { ...session.authorityInput } as unknown as Port;
      for (const [port, field] of Object.entries(PORT_FIELDS)) {
        authorityInput[field] = guarded(authorityInput[field], async (method, call) => {
          const here = point.at === 'port' && point.port === port && point.method === method && (point.index === undefined || completed === point.index);
          if (here && point.when === 'before') die();
          const result = await call();
          if (here) die();
          return result;
        });
      }
      return { ...session, authorityInput: authorityInput as unknown as ImportRunSession['authorityInput'] };
    },
  };

  if (point.at === 'write') {
    const collection = mongoose.connection.collection(point.collection) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = collection[point.method];
    spies.push(
      jest.spyOn(collection, point.method).mockImplementation(async function (...args: unknown[]) {
        const here = !dead && completed === point.index;
        if (dead) throw new Error('the process is gone');
        if (here && point.when === 'before') die();
        const result = await original.apply(collection, args);
        if (here) die();
        return result;
      }),
    );
  }

  return { context: wrappedContext, hit: () => dead, restore: () => spies.forEach((spy) => spy.mockRestore()) };
}

/** Frees the claim the dead run left, as an operator would once the process is confirmed gone. */
export async function recoverDeadRun(context: ImportRunContext, fixture: ImportRunFixture): Promise<void> {
  const row = await context.runs.read(fixture.plan.runId);
  if (!row?.claim) return;
  expect(await context.runs.recover(row.runId, row.planDigest, row.claim.token, row.completedSteps, null)).toBe('ok');
}

/** Stops a run at the point, resumes it under the same plan and checks the outcome against an uninterrupted one. */
export async function stopAndResume(fixture: ImportRunFixture, point: Point, baseline: ImportRunBaseline, expire = true): Promise<void> {
  const injected = injectFault(composeTestContext(), point);
  await applyImport(fixture.input, injected.context).finally(injected.restore);
  expect({ point, hit: injected.hit() }).toEqual({ point, hit: true });
  reopenPageWrites();

  const context = composeTestContext();
  await recoverDeadRun(context, fixture);
  if (expire) await expireLeases();
  const resumed = await applyImport(fixture.input, context);
  expect({ point, kind: resumed.kind, code: 'code' in resumed ? resumed.code : null }).toEqual(
    resumed.kind === 'written' ? { point, kind: 'written', code: null } : { point, kind: 'stopped', code: 'already-written' },
  );
  const verified = await verifyImport(fixture.input, context);
  expect({ point, kind: verified.kind, code: 'code' in verified ? verified.code : null }).toEqual({ point, kind: 'verified', code: null });
  await compareImportRunResult(fixture, baseline);
  expect(await raw('importRuns').countDocuments({})).toBe(1);
}

/**
 * The pages case of a test file: a page with its own access and an older version and a child that inherits, planned
 * once, run once uninterrupted for the outcome to compare with, and restored around each test.
 */
export function registerPagesCase(): { fixture: ImportRunFixture; baseline: ImportRunBaseline } {
  const current = {} as { fixture: ImportRunFixture; baseline: ImportRunBaseline };
  let restore: () => Promise<void>;
  beforeAll(async () => {
    current.fixture = await createImportRunFixture(await createImportRunWorld(), importRunPages());
    restore = await snapshotDatabase();
    await expect(applyImport(current.fixture.input, composeTestContext())).resolves.toMatchObject({ kind: 'written' });
    current.baseline = await readImportRunResult(current.fixture);
    reopenPageWrites();
    await restore();
  });
  afterAll(() => removeImportRunFixture(current.fixture));
  afterEach(async () => {
    jest.restoreAllMocks();
    reopenPageWrites();
    await restore();
  });
  return current;
}

/** The planned page steps of the pages case: `top`, with its own access, and its child, which inherits. */
export const topPageStep = (plan: Readonly<ImportPlan>): number => stepIndexOf(plan, 'page.create', 1);
export const childPageStep = (plan: Readonly<ImportPlan>): number => stepIndexOf(plan, 'page.create', 2);

/** Stops a run at the point and frees its claim, without resuming. */
export async function stopRun(fixture: ImportRunFixture, point: Point): Promise<ImportRunContext> {
  const injected = injectFault(composeTestContext(), point);
  await applyImport(fixture.input, injected.context).finally(injected.restore);
  expect(injected.hit()).toBe(true);
  reopenPageWrites();
  const context = composeTestContext();
  await recoverDeadRun(context, fixture);
  await expireLeases();
  return context;
}
