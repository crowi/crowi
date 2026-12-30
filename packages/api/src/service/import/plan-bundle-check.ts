/**
 * Whether a complete plan says what the records of its sealed bundle call for. Everything expected here is derived from
 * the bundle, the access result the plan holds and the choices the operator made in it; the plan's own rows are only
 * what is compared. Linear in the size of the bundle and the plan.
 */
import type { BundleRef, ValidationDiagnosticSummary } from '@crowi/import-contract';
import { pointsAtLeftOut, refuseImportAttachment } from './attachment-preparation';
import { groupBy, personUserId, sameStrings, sortById } from './plan-allocation';
import {
  authorRow,
  extractionRows,
  isZeroWork,
  itemRows,
  linkRow,
  listItems,
  revisionRow,
  type SourceBundle,
  samePlanValue,
  selectedRevisions,
} from './plan-decisions';
import type { HistorySelection, ImportPlan, MissingAuthor, PlanDecision, PlanRef, TargetId } from './plan-types';
import { importMembershipRefs, MISSING_AUTHOR_HELPER_REF, resolveImportAuthor } from './target-identities';

export type PlanBundleMismatch = 'records' | 'decisions';

const distinct = (values: readonly string[]): boolean => new Set(values).size === values.length;

/**
 * One choice for every page of the bundle, whose approval covers what it leaves out or opens up, and which names exactly
 * the history-access diagnostics of that page. The planner, the write and the re-check all judge a choice by this.
 */
export function validHistorySelections(
  bundle: SourceBundle,
  requiredDecisions: readonly ValidationDiagnosticSummary[],
  historySelections: readonly HistorySelection[],
): boolean {
  if (!distinct(historySelections.map((selection) => selection.page))) return false;
  if (
    !sameStrings(
      historySelections.map((selection) => selection.page),
      bundle.pages.keys(),
    )
  )
    return false;
  const past = groupBy(
    [...bundle.revisions.values()].filter((revision) => !revision.current),
    (revision) => revision.page,
  );
  const historyDiagnostics = groupBy(
    requiredDecisions.filter((diagnostic) => diagnostic.subject === 'history-access'),
    (diagnostic) => diagnostic.sourceRef as string,
  );
  return historySelections.every((selection) => {
    const page = bundle.pages.get(selection.page);
    if (!page) return false;
    const own = new Set((historyDiagnostics.get(selection.page) ?? []).map((diagnostic) => diagnostic.id));
    if (!distinct(selection.diagnosticIds) || !sameStrings(selection.diagnosticIds, own)) return false;
    if (selection.choice === 'current-only') {
      const needsApproval = (past.get(selection.page)?.length ?? 0) > 0 || own.size > 0;
      return needsApproval ? selection.approval === 'exclude-history' : selection.approval === 'none' || selection.approval === 'exclude-history';
    }
    if (selection.approval === 'exclude-history') return false;
    return selection.approval !== 'none' || (page.historyAccess === 'same-as-page' && own.size === 0);
  });
}

const HELPER_PAGE = 'helper/root';
const HELPER_REVISION = 'helper/revision/root';

type Scope = Readonly<{
  plan: ImportPlan;
  bundle: SourceBundle;
  selected: ReadonlySet<PlanRef>;
  /** Whether the bundle and the placement of its pages call for the helper root. */
  helper: boolean;
  /** The files the upload limit of the plan refuses, with the digest their exclusion row has to carry. */
  refused: ReadonlyMap<BundleRef<'attachment'>, string>;
}>;

/** The refused files are derived from the records, never from the plan's own rows. */
function refusedAttachments({ target }: ImportPlan, bundle: SourceBundle): Map<BundleRef<'attachment'>, string> {
  const refused = new Map<BundleRef<'attachment'>, string>();
  for (const record of bundle.attachments.values()) {
    const refusal = refuseImportAttachment(bundle.bundleDigest, record, target.upload.maxBytes);
    if (refusal) refused.set(record.ref, refusal.scopeDigest);
  }
  return refused;
}

/** A source page placed on the prefix itself is the import root; without one a helper page holds the imported pages. */
function helperRoot({ prefix, pages }: ImportPlan, bundle: SourceBundle): { needed: boolean; rootsValid: boolean } {
  const roots = pages.filter((page) => page.ref !== HELPER_PAGE && (page.path === prefix || page.path === `${prefix}/`));
  const rootsValid = roots.every((root) => {
    const record = bundle.pages.get(root.ref as BundleRef<'page'>);
    return !!record && record.parent === null && !record.parentMissing;
  });
  return { needed: roots.length === 0 && !isZeroWork(bundle.manifest), rootsValid };
}

function samePeopleAndRoles({ plan, bundle }: Scope): boolean {
  const { syntheticRoles } = plan.permissions.value;
  const missingAuthor = plan.decisions.some(
    (decision) => (decision.subject === 'author' || decision.subject === 'helper-author') && decision.action === 'missing-person',
  );
  return (
    sameStrings(
      plan.people.map((entry) => entry.ref),
      [...bundle.persons.map((person) => person.ref), ...(missingAuthor ? [MISSING_AUTHOR_HELPER_REF] : [])],
    ) &&
    sameStrings(
      plan.roles.map((entry) => entry.ref),
      [...bundle.roles.map((role) => role.ref), ...syntheticRoles.map((role) => role.ref)],
    )
  );
}

/** The people and Roles must already match, since each membership is looked up among them. */
function sameMemberships({ plan, bundle }: Scope): boolean {
  const synthetic = plan.permissions.value.syntheticMemberships.map(({ person, role }) => ({ ref: null, person, role }));
  const people = new Set(plan.people.map((entry) => entry.ref));
  const roles = new Set(plan.roles.map((entry) => entry.ref));
  if (!synthetic.every(({ person, role }) => people.has(person) && roles.has(role))) return false;
  const expected = new Map(
    importMembershipRefs({
      memberships: [...bundle.memberships, ...synthetic],
      people: plan.people,
      roles: plan.roles,
      runId: plan.runId,
    }).map(({ userId, roleId, ...refs }) => [`${userId}\0${roleId}`, refs]),
  );
  return (
    plan.memberships.length === expected.size &&
    plan.memberships.every(({ ref, refs, personRefs, roleRefs, step }) => {
      const wanted = expected.get(`${step.userId}\0${step.roleId}`);
      return !!wanted && samePlanValue({ ref, refs, personRefs, roleRefs }, wanted);
    })
  );
}

function sameContent({ plan, bundle, selected, helper, refused }: Scope): boolean {
  const pageRefs = [...bundle.pages.keys(), ...(helper ? [HELPER_PAGE] : [])];
  if (
    !sameStrings(
      plan.pages.map((page) => page.ref),
      pageRefs,
    )
  )
    return false;

  const revisions = new Map(plan.revisions.map((revision) => [revision.ref, revision]));
  if (revisions.size !== bundle.revisions.size + (helper ? 1 : 0)) return false;
  for (const record of bundle.revisions.values()) {
    const planned = revisions.get(record.ref);
    if (!planned || planned.pageRef !== record.page || planned.sourceOrdinal !== record.ordinal || planned.selected !== selected.has(record.ref)) return false;
  }
  const helperRevision = revisions.get(HELPER_REVISION);
  if (helper && (!helperRevision?.selected || helperRevision.pageRef !== HELPER_PAGE)) return false;

  for (const page of plan.pages) {
    const current = page.ref === HELPER_PAGE ? HELPER_REVISION : bundle.pages.get(page.ref as BundleRef<'page'>)?.currentRevision;
    const planned = revisions.get(current as PlanRef);
    if (!planned?.selected || planned.revisionId !== page.currentRevisionId) return false;
  }

  const kept = [...bundle.attachments.keys()].filter((ref) => !refused.has(ref));
  if (
    !sameStrings(
      plan.attachments.map((attachment) => attachment.ref),
      kept,
    ) ||
    plan.attachments.length !== kept.length
  )
    return false;
  if (!plan.attachments.every((attachment) => bundle.attachments.get(attachment.ref)?.page === attachment.pageRef)) return false;

  return (
    plan.links.length === bundle.links.size &&
    plan.links.every((link) => {
      const record = bundle.links.get(link.ref);
      if (!record || record.revision !== link.revision || (link.disposition === 'excluded-revision') !== !selected.has(link.revision)) return false;
      return link.disposition === 'excluded-revision' || !pointsAtLeftOut(record, refused) || link.disposition === 'inert';
    })
  );
}

/**
 * Whether every record that names an author is planned with that person's account, and each page was last updated by the
 * author of its current revision. The account of a record without an author follows from its decision row.
 */
function sameAuthors({ plan, bundle }: Scope): boolean {
  const userIds = new Map<PlanRef, TargetId>(plan.people.map((entry) => [entry.ref, personUserId(entry)]));
  const wrote = (author: PlanRef | null | undefined, userId: TargetId) => !author || userIds.get(author) === userId;
  const revisionAuthors = new Map<TargetId, TargetId>();
  for (const revision of plan.revisions) {
    if (!revision.selected) continue;
    if (!wrote(bundle.revisions.get(revision.ref as BundleRef<'revision'>)?.author, revision.authorId)) return false;
    revisionAuthors.set(revision.revisionId, revision.authorId);
  }
  return (
    plan.pages.every(
      (page) =>
        wrote(bundle.pages.get(page.ref as BundleRef<'page'>)?.creator, page.creatorId) &&
        revisionAuthors.get(page.currentRevisionId) === page.lastUpdateUserId,
    ) && plan.attachments.every((attachment) => wrote(bundle.attachments.get(attachment.ref)?.author, attachment.authorId))
  );
}

/** Whether the rows, apart from the exclusions, are exactly the ones the records and the operator's choices give. */
function sameDecisions({ plan, bundle, selected, helper, refused }: Scope): boolean {
  const stored = plan.decisions.filter((decision) => decision.action !== 'exclude-revision');
  /** The first row of each subject and record, which is where the operator's choice about it is read. */
  const chosen = new Map<string, PlanDecision>();
  for (const decision of stored) {
    const key = `${decision.subject}\0${decision.ref}`;
    if (!chosen.has(key)) chosen.set(key, decision);
  }
  const expected = new Map<string, PlanDecision>();
  /** Takes a list, not arguments: a large bundle has more rows than a call can take. */
  const want = (rows: readonly PlanDecision[]) => {
    for (const row of rows) expected.set(row.id, row);
  };
  want(extractionRows(bundle));

  const userIds = new Map<PlanRef, TargetId>(plan.people.map((entry) => [entry.ref, personUserId(entry)]));
  const authorIds = new Map<PlanRef, TargetId>();
  for (const page of plan.pages) authorIds.set(page.ref, page.creatorId);
  for (const revision of plan.revisions) if (revision.selected) authorIds.set(revision.ref, revision.authorId);
  for (const attachment of plan.attachments) authorIds.set(attachment.ref, attachment.authorId);
  /** The author chosen for a record that has none, when the record is planned with that person. */
  const authorOf = (subject: 'author' | 'helper-author', ref: PlanRef, records: readonly PlanRef[] = [ref]): MissingAuthor | null => {
    const author: MissingAuthor = chosen.get(`${subject}\0${ref}`)?.person ?? 'missing-person';
    const userId = userIds.get(resolveImportAuthor(null, author) as PlanRef);
    return userId !== undefined && records.every((record) => authorIds.get(record) === userId) ? author : null;
  };

  if (helper) {
    const author = authorOf('helper-author', HELPER_PAGE, [HELPER_PAGE, HELPER_REVISION]);
    if (author === null) return false;
    want([authorRow(bundle, 'helper-author', HELPER_PAGE, author)]);
  }

  const originals = new Set<BundleRef<'revision'>>();
  for (const decision of stored) {
    if (decision.subject !== 'original-body') continue;
    const revision = bundle.revisions.get(decision.ref as BundleRef<'revision'>);
    if (!revision || !selected.has(revision.ref) || revision.bodyConversion !== 'none') return false;
    originals.add(revision.ref);
    want([revisionRow(bundle, 'original-body', revision.ref, 'keep-original')]);
  }
  want(
    [...refused].map(([ref, scopeDigest]) => ({
      id: `attachment:${ref}:leave-out`,
      subject: 'attachment' as const,
      ref,
      action: 'leave-out',
      scopeDigest,
    })),
  );
  /** The links whose row follows from the records, from a file left out or from keeping an original text. */
  const settled = new Set<PlanRef>();
  for (const link of bundle.links.values()) {
    const revision = link.revision as BundleRef<'revision'>;
    if (!originals.has(revision) && !(selected.has(revision) && pointsAtLeftOut(link, refused))) continue;
    settled.add(link.ref);
    want([linkRow(bundle, link.ref, 'inert-link')]);
  }

  // The placement of missing parents is one choice for the whole bundle.
  const parents = stored.some((decision) => decision.action === 'accept-preserve-path') ? 'preserve-path' : 'root';
  const { items, unclassified } = listItems(bundle, plan.target);
  if (unclassified.length > 0) return false;
  for (const item of items) {
    if ((item.revision !== null && !selected.has(item.revision)) || settled.has(item.ref)) continue;
    let value: string = item.kind === 'missingParents' ? parents : '';
    if (item.kind === 'missingAuthors') {
      // A file left out is not planned, so no planned author can agree with the row.
      const author = authorOf('author', item.ref, refused.has(item.ref as BundleRef<'attachment'>) ? [] : [item.ref]);
      if (author === null) return false;
      value = author;
    }
    if (item.kind === 'unresolvedLinks' || item.kind === 'lostFragments') settled.add(item.ref);
    want(itemRows(bundle, item, value));
  }

  // What only the conversion of a body finds cannot be derived: such a row is checked for what it names, and its absence
  // is left to the re-check of the body provider.
  for (const decision of stored) {
    const { subject, ref, action } = decision;
    if (expected.has(decision.id) || chosen.get(`${subject}\0${ref}`) !== decision) continue;
    if (subject === 'link') {
      const link = bundle.links.get(ref as BundleRef<'link'>);
      if (!link || settled.has(link.ref) || !selected.has(link.revision as BundleRef<'revision'>)) continue;
      if (action === 'inert-link') want([linkRow(bundle, link.ref, action)]);
      const { classification, destination } = link;
      const headingOfPage = classification.type === 'source' && classification.ref.startsWith('page/') && !!destination.fragment;
      if (action === 'drop-fragment' && headingOfPage) want([linkRow(bundle, link.ref, action)]);
    } else if (subject === 'source-address') {
      const revision = bundle.revisions.get(ref as BundleRef<'revision'>);
      if (!revision || !selected.has(revision.ref) || originals.has(revision.ref) || revision.bodyConversion !== 'none') continue;
      if (action === 'keep' || action === 'stop') want([revisionRow(bundle, 'source-address', revision.ref, action)]);
    }
  }

  return (
    stored.length === expected.size &&
    stored.every((decision) => {
      const row = expected.get(decision.id);
      return !!row && samePlanValue(row, decision);
    })
  );
}

/** `excluded` are the exclusion rows derived from the same bundle and history choices. */
export function comparePlanWithBundle(
  plan: ImportPlan,
  bundle: SourceBundle,
  requiredDecisions: readonly ValidationDiagnosticSummary[],
  excluded: readonly PlanDecision[],
): PlanBundleMismatch[] {
  const { historySelections, resolvedDecisionIds } = plan.permissions.value;
  const { needed, rootsValid } = helperRoot(plan, bundle);
  const selected = selectedRevisions(bundle, historySelections, needed);
  const scope: Scope = { plan, bundle, selected, helper: needed, refused: refusedAttachments(plan, bundle) };

  const records = rootsValid && samePeopleAndRoles(scope) && sameMemberships(scope) && sameContent(scope) && sameAuthors(scope);

  const resolved = new Set(resolvedDecisionIds);
  const exclusions = sortById(plan.decisions.filter((decision) => decision.action === 'exclude-revision'));
  const decisions =
    validHistorySelections(bundle, requiredDecisions, historySelections) &&
    samePlanValue(exclusions, excluded) &&
    requiredDecisions.every(({ id, subject }) => (subject !== 'permission' && subject !== 'history-access') || resolved.has(id)) &&
    sameDecisions(scope);

  return [...(records ? [] : ['records' as const]), ...(decisions ? [] : ['decisions' as const])];
}
