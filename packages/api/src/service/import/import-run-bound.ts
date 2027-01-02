/**
 * The values of a run that come from its accepted plan alone: the identity it is claimed under, and the counts and the
 * subject a report shows next to its row. Nothing here reads the database or a file.
 */
import type { Digest } from '@crowi/import-contract';
import { IMPORT_COUNT_KINDS, type ImportCountKind, type ImportRunRecord, type ImportRunSummary } from 'src/repository/import-run-repository';
import type { ImportRunReport, ImportRunSubject } from './import-run-report';
import type { ImportRunIdentity } from './maintenance';
import { personUserId } from './plan-allocation';
import type { ImportPlan, ImportPlanStep, PlanRef, StepKind } from './plan-types';

/** What completing a step of each kind adds to the counts; `page.create` publishes the first revision too. */
const COUNTED: Record<StepKind, readonly ImportCountKind[]> = {
  'person.create': ['people'],
  'person.map': ['people'],
  'role.create': ['roles'],
  'role.map': ['roles'],
  'membership.add': ['memberships'],
  'attachment.store': ['files'],
  'page.create': ['pages', 'revisions'],
  'revision.append': ['revisions'],
  'page.verify': [],
  'run.verify': [],
};

type PlanIndex = Readonly<{
  /** `done[kind][n]` counts the first `n` steps, so a report never walks the steps. */
  done: Record<ImportCountKind, Uint32Array>;
  subject(step: ImportPlanStep): ImportRunSubject | null;
}>;

const indexes = new WeakMap<Readonly<ImportPlan>, PlanIndex>();

const named = (name: string | undefined): string | null => (name === undefined || name.includes('@') ? null : name);

function buildIndex(plan: Readonly<ImportPlan>): PlanIndex {
  const done = Object.fromEntries(IMPORT_COUNT_KINDS.map((kind) => [kind, new Uint32Array(plan.steps.length + 1)])) as Record<ImportCountKind, Uint32Array>;
  plan.steps.forEach((step, position) => {
    for (const kind of IMPORT_COUNT_KINDS) done[kind][position + 1] = done[kind][position] + (COUNTED[step.kind].includes(kind) ? 1 : 0);
  });

  const personNames = new Map<PlanRef, string>();
  const userNames = new Map<string, string>();
  for (const entry of plan.people) {
    const name = entry.step.kind === 'person.create' ? entry.step.name : entry.step.expected.name;
    personNames.set(entry.ref, name);
    userNames.set(personUserId(entry), name);
  }
  const roleNames = new Map(plan.roles.map(({ ref, step }) => [ref, step.kind === 'role.create' ? step.displayName : step.expected.displayName]));
  const memberships = new Map(plan.memberships.map((entry) => [entry.ref, entry.step]));
  const pagePaths = new Map(plan.pages.map((page) => [page.ref, page.path]));
  const attachmentPages = new Map<PlanRef, PlanRef>(plan.attachments.map((attachment) => [attachment.ref, attachment.pageRef]));
  const revisionPages = new Map(plan.revisions.map((revision) => [revision.ref, revision.pageRef]));

  const about = (targetId: string, values: Partial<Omit<ImportRunSubject, 'targetId'>>): ImportRunSubject => ({
    targetId,
    path: null,
    name: null,
    roleName: null,
    ...values,
  });
  const pageOf = (targetId: string, page: PlanRef | undefined) => about(targetId, { path: (page && pagePaths.get(page)) ?? null });

  return {
    done,
    subject({ kind, ref, targetId }) {
      switch (kind) {
        case 'person.create':
        case 'person.map':
          return about(targetId, { name: named(personNames.get(ref)) });
        case 'role.create':
        case 'role.map':
          return about(targetId, { roleName: named(roleNames.get(ref)) });
        case 'membership.add': {
          const step = memberships.get(ref);
          return about(targetId, { name: named(step && userNames.get(step.userId)), roleName: named(step?.role.displayName) });
        }
        case 'attachment.store':
          return pageOf(targetId, attachmentPages.get(ref));
        case 'page.create':
        case 'page.verify':
          return pageOf(targetId, ref);
        case 'revision.append':
          return pageOf(targetId, revisionPages.get(ref));
        case 'run.verify':
          return null;
      }
    },
  };
}

function indexOf(plan: Readonly<ImportPlan>): PlanIndex {
  let index = indexes.get(plan);
  if (!index) {
    index = buildIndex(plan);
    indexes.set(plan, index);
  }
  return index;
}

const totalsOf = (plan: Readonly<ImportPlan>): ImportRunSummary['counts'] => {
  const { done } = indexOf(plan);
  return {
    people: plan.people.length,
    roles: plan.roles.length,
    memberships: plan.memberships.length,
    pages: done.pages[plan.steps.length],
    revisions: done.revisions[plan.steps.length],
    files: done.files[plan.steps.length],
  };
};

export function importRunIdentityOf(plan: Readonly<ImportPlan>, planDigest: Digest, buildVersion: string): ImportRunIdentity {
  return {
    runId: plan.runId,
    sourceIdentityDigest: plan.sourceIdentityDigest,
    bundleDigest: plan.bundleDigest,
    planDigest,
    buildVersion,
    summary: {
      prefix: plan.prefix,
      adapter: { name: plan.adapter.name, version: plan.adapter.version },
      totalSteps: plan.steps.length,
      counts: totalsOf(plan),
    },
  };
}

/** `undefined` when the row is not the run of this plan. */
export function buildImportRunBound(
  plan: Readonly<ImportPlan>,
  planDigest: Digest,
  row: Pick<ImportRunRecord, 'runId' | 'planDigest' | 'completedSteps'>,
  stepIndex: number | null,
): Readonly<{ counts: NonNullable<ImportRunReport['counts']>; subject: ImportRunSubject | null }> | undefined {
  if (row.runId !== plan.runId || row.planDigest !== planDigest) return undefined;
  const index = indexOf(plan);
  const totals = totalsOf(plan);
  const completed = Math.min(Math.max(row.completedSteps, 0), plan.steps.length);
  const counts = Object.fromEntries(IMPORT_COUNT_KINDS.map((kind) => [kind, { done: index.done[kind][completed], total: totals[kind] }])) as NonNullable<
    ImportRunReport['counts']
  >;
  const step = stepIndex === null ? undefined : plan.steps[stepIndex];
  return { counts, subject: step ? index.subject(step) : null };
}
