/**
 * Whether the target of an import is still the one its plan was accepted for, judged on what a read-only port answers.
 * When each judgment is made is the run's decision.
 */
import type { ImportRunTargetReader, RegionOccupant } from 'src/repository/import-plan-target-repository';
import { isWithinSegment } from 'src/service/page-access/anchor-resolver';
import type { ImportRunCode } from './maintenance';
import { samePlanValue } from './plan-decisions';
import { ImportPlanError } from './plan-file';
import type { AncestorFact, ImportPlan, PlanRef, TargetId } from './plan-types';

/** The reasons of a wiki that is not ready which mean something a run can report. */
const NOT_READY_CODES: ReadonlyMap<string, ImportRunCode> = new Map([
  ['activation', 'page-permission-model-required'],
  ['gate', 'target-operation-busy'],
  ['identity', 'target-changed'],
  ['root', 'target-changed'],
  ['everyone', 'target-changed'],
  ['origin', 'target-changed'],
]);

/** `null` for a failure that says nothing about the target, which is thrown on. */
function refusalCodeOf(error: unknown): ImportRunCode | null {
  if (!(error instanceof ImportPlanError)) return null;
  if (error.code === 'mapping-invalid') return error.reason === 'origin' ? 'target-changed' : null;
  if (error.code !== 'target-not-ready') return null;
  return NOT_READY_CODES.get(error.reason) ?? null;
}

export async function checkImportFixedTarget(
  plan: Readonly<ImportPlan>,
  reader: ImportRunTargetReader,
): Promise<{ kind: 'matches' } | { kind: 'refused'; code: ImportRunCode }> {
  // Pages the run itself puts under the prefix are the region judgment's concern.
  const outside = (ancestors: readonly AncestorFact[]): AncestorFact[] =>
    ancestors.filter((ancestor) => !isWithinSegment(ancestor.path, plan.prefix)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  try {
    const facts = await reader.readFixedTargetFacts(plan.target.originInputs.operator);
    const ancestors = await reader.readAncestors([plan.prefix]);
    const same = samePlanValue({ ...facts, ancestors: outside(ancestors) }, { ...plan.target, ancestors: outside(plan.target.ancestors) });
    return same ? { kind: 'matches' } : { kind: 'refused', code: 'target-changed' };
  } catch (error) {
    const code = refusalCodeOf(error);
    if (code === null) throw error;
    return { kind: 'refused', code };
  }
}

/** The ordinary and the portal path of one name. */
export function importPathTwins(path: string): readonly string[] {
  const ordinary = path.replace(/\/$/, '');
  return [ordinary, `${ordinary}/`];
}

type PlannedPageStep = Readonly<{ stepIndex: number; targetId: TargetId; ref: PlanRef; path: string }>;

type PageSteps = Readonly<{ inStepOrder: readonly PlannedPageStep[]; byId: ReadonlyMap<TargetId, PlannedPageStep> }>;

const pageSteps = new WeakMap<Readonly<ImportPlan>, PageSteps>();

/** Built once per plan: a write asks about its own path only and must not walk every planned page. */
function pageStepsOf(plan: Readonly<ImportPlan>): PageSteps {
  let found = pageSteps.get(plan);
  if (!found) {
    const paths = new Map(plan.pages.map((page) => [page.ref, page.path]));
    const inStepOrder = plan.steps.flatMap((step) =>
      step.kind === 'page.create' ? [{ stepIndex: step.index, targetId: step.targetId, ref: step.ref, path: paths.get(step.ref) as string }] : [],
    );
    found = { inStepOrder, byId: new Map(inStepOrder.map((page) => [page.targetId, page])) };
    pageSteps.set(plan, found);
  }
  return found;
}

/**
 * The only rows the region may hold: a page a completed step published, still where the plan put it, and the page of the
 * current step, whose contents the run judges itself.
 */
export function judgeImportOccupants(
  plan: Readonly<ImportPlan>,
  completedSteps: number,
  occupants: readonly RegionOccupant[],
): { kind: 'matches' } | { kind: 'refused'; code: 'page-path-conflict'; targetId: TargetId } {
  const { byId } = pageStepsOf(plan);
  const refused = occupants.find((occupant) => {
    const page = byId.get(occupant.id);
    if (!page) return true;
    if (page.stepIndex === completedSteps) return false;
    return !(
      page.stepIndex < completedSteps &&
      occupant.path === page.path &&
      occupant.status === 'published' &&
      occupant.redirectTo === null &&
      occupant.transitionOwner === null
    );
  });
  return refused ? { kind: 'refused', code: 'page-path-conflict', targetId: refused.id } : { kind: 'matches' };
}

/** The pages of completed steps that a scan of the whole region did not meet, in step order. */
export function findMissingImportPages(
  plan: Readonly<ImportPlan>,
  completedSteps: number,
  occupants: readonly RegionOccupant[],
): readonly Readonly<{ targetId: TargetId; ref: PlanRef; path: string }>[] {
  const present = new Set(occupants.map((occupant) => occupant.id));
  return pageStepsOf(plan)
    .inStepOrder.filter((page) => page.stepIndex < completedSteps && !present.has(page.targetId))
    .map(({ targetId, ref, path }) => ({ targetId, ref, path }));
}
