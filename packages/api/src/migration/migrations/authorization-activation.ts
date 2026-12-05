import type Crowi from 'src/crowi';
import { ActivationStateError, enableActivationArm, readActivationState } from 'src/models/authorization-activation-state';
import { runActivationClosureCheck } from 'src/service/page-access/activation-arm';
import { checkCutoverReadiness } from 'src/service/page-access/cutover-reconcile';
import type { ActivationArm, ActivationClosure, ModelAuthorityWriteReadiness } from 'src/service/page-access/model-authority-readiness';
import * as readiness from 'src/service/page-access/model-authority-readiness';

import { type DetectReport, defineMigration, type MigrationContext, type PreflightMigrationDefinition } from '../types';

/**
 * The three activation arms, each enabled by its own forward-only migration that an operator applies by id while
 * every API replica is stopped. They are `explicitOnly`: a bare `migrate apply` skips them and boot never probes
 * them, so a deployment keeps running with an arm off until the operator decides otherwise. Each stage re-checks
 * its own prerequisites (earlier arms included), so applying one by id can never skip ahead.
 *
 * Every prerequisite is judged against this process's build and loaded plugins only; that is why the arms are
 * enabled with the replicas stopped and the CLI deployed from the build the replicas will start with.
 */

type ModelAuthorityWriteFailure = Extract<ModelAuthorityWriteReadiness, { ok: false }>['reason'];

export type ActivationMigrationReason = 'required-closure-not-ready' | 'model-authority-write-not-ready' | 'activation-conflict';

/**
 * Why an activation migration refused. Every field is a closed enumeration, so the message the runner records in
 * `migrationApplications` and the CLI prints carries no plugin name, setting, identifier or driver text.
 */
export class ActivationMigrationError extends Error {
  readonly migrationId: string;
  readonly arm: ActivationArm;
  readonly reason: ActivationMigrationReason;
  readonly closures: readonly ActivationClosure[];
  readonly writeReadinessReason: ModelAuthorityWriteFailure | null;

  constructor(input: {
    migrationId: string;
    arm: ActivationArm;
    reason: ActivationMigrationReason;
    closures?: readonly ActivationClosure[];
    writeReadinessReason?: ModelAuthorityWriteFailure;
  }) {
    const closures = Object.freeze([...(input.closures ?? [])]);
    const writeReadinessReason = input.writeReadinessReason ?? null;
    super(
      `${input.migrationId}: arm ${input.arm} not enabled (${input.reason})` +
        (closures.length > 0 ? ` closures=${closures.join(',')}` : '') +
        (writeReadinessReason ? ` writeReadiness=${writeReadinessReason}` : ''),
    );
    this.name = 'ActivationMigrationError';
    this.migrationId = input.migrationId;
    this.arm = input.arm;
    this.reason = input.reason;
    this.closures = closures;
    this.writeReadinessReason = writeReadinessReason;
  }
}

/**
 * The prerequisites the migration-and-cutover leaf owns for `model-authority`: the frozen cutover's complete evidence,
 * a clean reconciliation that matches it and the search backend its barrier ran against (`checkCutoverReadiness`).
 * Tests swap it with `jest.spyOn`. Deliberately not frozen.
 */
export const CUTOVER_READINESS = {
  check: (crowi: Crowi): Promise<boolean> => checkCutoverReadiness(crowi),
};

const migrationIdOf = (arm: ActivationArm): string => `authorization-enable-${arm}`;

/** A throwing cutover check reads as "not ready", never as an escaped error. */
const isCutoverReady = (crowi: Crowi): Promise<boolean> => CUTOVER_READINESS.check(crowi).catch(() => false);

/** Prerequisites other than the earlier arms, all evaluated (no first-failure stop), for the `plan` report. */
interface PrerequisiteReport {
  closuresNotReady: ActivationClosure[];
  writeReadinessReason: ModelAuthorityWriteFailure | null;
  cutoverReady: boolean | null;
}

async function failingClosures(crowi: Crowi, arm: ActivationArm): Promise<ActivationClosure[]> {
  const failing: ActivationClosure[] = [];
  for (const closure of readiness.ACTIVATION_REQUIRED_CLOSURES[arm]) {
    if (!(await runActivationClosureCheck(crowi, closure))) failing.push(closure);
  }
  return failing;
}

async function evaluatePrerequisites(crowi: Crowi, arm: ActivationArm): Promise<PrerequisiteReport> {
  const closuresNotReady = await failingClosures(crowi, arm);
  if (arm !== 'model-authority') return { closuresNotReady, writeReadinessReason: null, cutoverReady: null };
  const write = readiness.assertModelAuthorityWriteReady(crowi);
  return {
    closuresNotReady,
    writeReadinessReason: write.ok ? null : write.reason,
    cutoverReady: await isCutoverReady(crowi),
  };
}

/**
 * Throw unless `arm` may be enabled now, checking in a fixed order and stopping at the first failure: every
 * earlier arm on, every closure the arm requires, then (for `model-authority` only) the write readiness and the
 * cutover leaf's prerequisites. Reads the latest stored state, never the boot snapshot.
 */
export async function assertArmMigrationReady(crowi: Crowi, arm: ActivationArm): Promise<void> {
  const migrationId = migrationIdOf(arm);
  const state = await readActivationState(crowi);
  if (readiness.ARM_ORDER.slice(0, readiness.ARM_ORDER.indexOf(arm)).some((earlier) => !state.arms[earlier])) {
    throw new ActivationMigrationError({ migrationId, arm, reason: 'required-closure-not-ready' });
  }

  for (const closure of readiness.ACTIVATION_REQUIRED_CLOSURES[arm]) {
    if (!(await runActivationClosureCheck(crowi, closure))) {
      throw new ActivationMigrationError({ migrationId, arm, reason: 'required-closure-not-ready', closures: [closure] });
    }
  }

  if (arm !== 'model-authority') return;
  const write = readiness.assertModelAuthorityWriteReady(crowi);
  if (!write.ok) throw new ActivationMigrationError({ migrationId, arm, reason: 'model-authority-write-not-ready', writeReadinessReason: write.reason });
  if (!(await isCutoverReady(crowi))) {
    throw new ActivationMigrationError({ migrationId, arm, reason: 'required-closure-not-ready' });
  }
}

function toDetectReport(arm: ActivationArm, enabled: boolean, report: PrerequisiteReport): DetectReport {
  const missing: string[] = [];
  if (report.closuresNotReady.length > 0) missing.push(`closures not ready: ${report.closuresNotReady.join(', ')}`);
  if (report.writeReadinessReason) missing.push(`write readiness: ${report.writeReadinessReason}`);
  if (report.cutoverReady === false) missing.push('cutover prerequisites not ready');
  const ready = missing.length === 0;
  return {
    summary: `arm ${arm} is ${enabled ? 'enabled' : 'disabled'}; prerequisites ${ready ? 'hold' : `do not hold (${missing.join('; ')})`}`,
    counts: { enabled: enabled ? 1 : 0, prerequisitesReady: ready ? 1 : 0, closuresNotReady: report.closuresNotReady.length },
  };
}

function defineArmMigration(arm: ActivationArm, order: number, description: string): PreflightMigrationDefinition {
  const id = migrationIdOf(arm);
  const stageName = `enable-${arm}`;
  return defineMigration({
    id,
    fromVersion: '2.1',
    toVersion: '2.1',
    layer: 'preflight',
    severity: 'blocking',
    explicitOnly: true,
    order,
    description,

    // The arm's stored value, not the application history: a missed prerequisite keeps it pending.
    isPending: async (ctx: MigrationContext) => !(await readActivationState(ctx.crowi)).arms[arm],

    detect: async (ctx: MigrationContext) => {
      const state = await readActivationState(ctx.crowi);
      return toDetectReport(arm, state.arms[arm], await evaluatePrerequisites(ctx.crowi, arm));
    },

    stages: [
      {
        name: stageName,
        fn: async (ctx: MigrationContext) => {
          if (ctx.dryRun) return { name: stageName, transformed: 0 };
          await assertArmMigrationReady(ctx.crowi, arm);
          try {
            await enableActivationArm(ctx.crowi, arm);
          } catch (err) {
            if (err instanceof ActivationStateError && err.code === 'activation-conflict') {
              throw new ActivationMigrationError({ migrationId: id, arm, reason: 'activation-conflict' });
            }
            throw err;
          }
          return { name: stageName, transformed: 1 };
        },
      },
    ],
  });
}

export const enableRevisionStaging = defineArmMigration(
  'revision-staging',
  100,
  'Enable the revision-staging authorization arm (maintenance window only, apply by --id)',
);

export const enablePageMarkerProducers = defineArmMigration(
  'page-marker-producers',
  101,
  'Enable the page-marker-producers authorization arm (maintenance window only, apply by --id)',
);

export const enableModelAuthority = defineArmMigration(
  'model-authority',
  102,
  'Enable the model-authority authorization arm (maintenance window only, apply by --id)',
);
