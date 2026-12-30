/**
 * The bodies provider of the import planner: reads every selected revision of a sealed bundle, prepares each one with
 * `prepareImportedRevision`, and checks the links to headings across revisions. One revision body is held at a time.
 */
import { safeDecodeFragment } from '@crowi/api-contract/html-sanitizer';
import {
  type BundleRef,
  type BundleSource,
  type Digest,
  enumerateBodyDestinations,
  type ImportDiagnostic,
  type LinkRecord,
  type RevisionRecord,
  readRecords,
  STREAM_KINDS,
  type StreamKind,
} from '@crowi/import-contract';
import {
  type BodyLinkInput,
  type BodyPreparationInput,
  type BodyPreparationIssue,
  type PlannedBodyTarget,
  type PreparedImportedRevision,
  parseBodyContributions,
  prepareImportedRevision,
  type ViewableHeadingAnchor,
} from './body-preparation';
import { groupBy, importIssue } from './plan-allocation';
import { decisionRow, diagnosticEvidence, samePlanValue } from './plan-decisions';
import {
  type BodyContribution,
  type Contribution,
  digestLinkDestination,
  type ImportPlan,
  type ImportPlanProviders,
  type ImportTargetDraft,
  type LinkPlan,
  type PersonPlanEntry,
  type PlanDecision,
  type PlanIssue,
  type PlanRef,
  type PreparationInput,
  type SelectedRevisionPlan,
  type TargetId,
} from './plan-types';

/** The values of a plan a revision's input is built from; both a draft and an accepted plan provide them. */
export type BodyInputContext = Readonly<{
  source: BundleSource;
  bundleDigest: Digest;
  pages: readonly Readonly<{ ref: PlanRef; path: string }>[];
  people: readonly PersonPlanEntry[];
  attachments: readonly Readonly<{ ref: BundleRef<'attachment'>; attachmentId: TargetId }>[];
  links: readonly LinkPlan[];
  decisions: readonly PlanDecision[];
  sourceAddressText: 'stop' | 'keep';
  targetOrigins: readonly string[];
  backlinkOrigins: readonly string[];
  includeLoopback: boolean;
}>;

type Fragment = Readonly<{ anchorId: string; targetRevision: BundleRef<'revision'> }>;

type BodyInputEntry = Readonly<{
  revision: RevisionRecord | null;
  revisionPlan: SelectedRevisionPlan;
  links: readonly LinkRecord[];
  diagnostics: readonly ImportDiagnostic[];
  fragments: ReadonlyMap<BundleRef<'link'>, Fragment>;
}>;

function lookup<K, V>(map: ReadonlyMap<K, V>, key: K, what: string): V {
  const value = map.get(key);
  if (value === undefined) throw new Error(`The import plan has no ${what} for this reference.`);
  return value;
}

/** Indexes the plan once, so that building every revision's input takes time linear in the revisions and links. */
export function createBodyInputBuilder(context: BodyInputContext): (entry: BodyInputEntry) => BodyPreparationInput {
  const links = new Map(context.links.map((link) => [link.ref as string, link]));
  const paths = new Map(context.pages.map((page) => [page.ref as string, page.path]));
  const usernames = new Map(context.people.map(({ ref, step }) => [ref as string, step.kind === 'person.create' ? step.username : step.expected.username]));
  const attachmentIds = new Map(context.attachments.map((attachment) => [attachment.ref as string, attachment.attachmentId]));
  const decisions = groupBy(context.decisions, (decision) => decision.ref);

  const targetOf = (record: LinkRecord, plan: LinkPlan, fragment: Fragment | null): PlannedBodyTarget => {
    // An excluded attachment has no id, so an inert link looks up nothing.
    if (plan.disposition === 'inert') return { kind: 'inert' };
    const { classification } = record;
    if (classification.type === 'external') return { kind: 'external', url: classification.url };
    if (classification.type === 'unresolved') return { kind: 'inert' };
    const { ref } = classification;
    if (ref.startsWith('page/')) return { kind: 'page', ref: ref as BundleRef<'page'>, path: lookup(paths, ref, 'page'), fragment };
    if (ref.startsWith('person/')) return { kind: 'person', ref: ref as BundleRef<'person'>, username: lookup(usernames, ref, 'person') };
    return { kind: 'attachment', ref: ref as BundleRef<'attachment'>, attachmentId: lookup(attachmentIds, ref, 'attachment') };
  };

  return ({ revision, revisionPlan, links: records, diagnostics, fragments }) => {
    const bodyLinks = records.map((record): BodyLinkInput => {
      const plan = lookup(links, record.ref as string, 'link');
      return { record, plan, target: targetOf(record, plan, fragments.get(record.ref) ?? null) };
    });
    const own = [revisionPlan.ref, ...records.map((record) => record.ref)].flatMap((ref) => decisions.get(ref) ?? []);
    const chosen = own.find((decision) => decision.subject === 'source-address' && decision.ref === revisionPlan.ref)?.action;
    return {
      source: context.source,
      bundleDigest: context.bundleDigest,
      revision,
      revisionPlan,
      pagePath: lookup(paths, revisionPlan.pageRef, 'page'),
      links: bodyLinks,
      diagnostics,
      decisions: own,
      targetOrigins: context.targetOrigins,
      backlinkOrigins: context.backlinkOrigins,
      includeLoopback: context.includeLoopback,
      sourceAddressText: (chosen as 'stop' | 'keep' | undefined) ?? context.sourceAddressText,
    };
  };
}

// ---------------------------------------------------------------------------------------------
// Issues
// ---------------------------------------------------------------------------------------------

const carried = ({ diagnosticId, observed, limit, originalBodyAvailable }: BodyPreparationIssue) => ({
  ...(diagnosticId !== undefined && { diagnosticId }),
  ...(observed !== undefined && { observed }),
  ...(limit !== undefined && { limit }),
  ...(originalBodyAvailable !== undefined && { originalBodyAvailable }),
});

/** A refusal no decision can resolve. A link-decision-missing reaches this only when nothing can be decided for it. */
function toPlanIssue(issue: BodyPreparationIssue): PlanIssue {
  const { code, revision, link } = issue;
  if (code === 'source-address-visible') return importIssue(code, { refs: [revision], decisionKind: 'sourceAddresses', ...carried(issue) });
  if (code === 'empty-body-decision') return importIssue(code, { refs: [revision], ...carried(issue) });
  return importIssue('preparation-rejected', { reason: code, refs: link ? [revision, link] : [revision], ...carried(issue) });
}

const linkIssue = (
  kind: 'lostFragments' | 'unresolvedLinks',
  link: BundleRef<'link'>,
  revision: PlanRef,
  extra: Partial<Omit<PlanIssue, 'code'>> = {},
): PlanIssue => importIssue('link-decision-missing', { ...extra, refs: [link, revision], decisionKind: kind });

// ---------------------------------------------------------------------------------------------
// One revision
// ---------------------------------------------------------------------------------------------

const isHeadingLink = (record: LinkRecord, plan: LinkPlan): boolean =>
  plan.disposition === 'rewrite' &&
  record.classification.type === 'source' &&
  record.classification.ref.startsWith('page/') &&
  Boolean(record.destination.fragment);

/** The input with these links treated as assumed decisions say, made with the same evidence the planner binds. */
function assume(input: BodyPreparationInput, refs: ReadonlySet<string>, action: 'inert-link' | 'drop-fragment'): BodyPreparationInput {
  if (refs.size === 0) return input;
  const diagnostics = new Map(input.diagnostics.map((diagnostic) => [diagnostic.id, diagnostic]));
  const rows: PlanDecision[] = [];
  const links = input.links.map((link): BodyLinkInput => {
    const { record, plan, target } = link;
    if (!refs.has(record.ref)) return link;
    const diagnostic = record.classification.type === 'unresolved' ? diagnostics.get(record.classification.diagnostic) : undefined;
    rows.push(
      decisionRow(input.bundleDigest, { subject: 'link', ref: record.ref, action, ...(diagnostic && { id: diagnostic.id }) }, [
        digestLinkDestination(record),
        record.location,
        diagnostic ? diagnosticEvidence(diagnostic) : null,
      ]),
    );
    if (action === 'inert-link') return { record, plan: { ...plan, disposition: 'inert' }, target: { kind: 'inert' } };
    return { record, plan: { ...plan, disposition: 'drop-fragment' }, target: target.kind === 'page' ? { ...target, fragment: null } : target };
  });
  return { ...input, links, decisions: [...input.decisions, ...rows] };
}

/** The links whose fragment an approved decision already drops, read before any assumption is applied. */
const droppedByDecision = (input: BodyPreparationInput): ReadonlySet<string> =>
  new Set(input.links.filter((link) => link.plan.disposition === 'drop-fragment').map((link) => link.record.ref));

type Settled = Readonly<{
  input: BodyPreparationInput;
  prepared: PreparedImportedRevision | null;
  /** What the operator has to decide about this revision, one row per link and one for its addresses. */
  records: ReadonlyMap<string, PlanIssue>;
  failures: readonly PlanIssue[];
}>;

/**
 * `prepareImportedRevision` reports the first refusal only, and the planner asks a provider a few times, so every
 * refused place of a revision is collected here by preparing it again with an assumed decision for each.
 */
async function settle(
  first: BodyPreparationInput,
  approvedDrop: ReadonlySet<string>,
  initial: ReadonlyMap<string, PlanIssue>,
  signal?: AbortSignal,
): Promise<Settled> {
  const records = new Map(initial);
  let input = first;
  for (;;) {
    signal?.throwIfAborted();
    const result = await prepareImportedRevision(input);
    if (result.kind === 'prepared') return { input, prepared: result.revision, records, failures: [] };

    const { issue } = result;
    const revision = issue.revision;
    if (issue.code === 'source-address-visible' && input.sourceAddressText === 'stop') {
      records.set('source-address', toPlanIssue(issue));
      input = { ...input, sourceAddressText: 'keep' };
      continue;
    }
    const link = issue.code === 'link-decision-missing' ? input.links.find((item) => item.record.ref === issue.link) : undefined;
    if (link) {
      const { ref } = link.record;
      // A second decision for the link cannot be made: the plan holds one row per link.
      if (approvedDrop.has(ref)) {
        const refused = importIssue('preparation-rejected', { reason: 'body-rewrite-mismatch', refs: [revision, ref], ...carried(issue) });
        return { input, prepared: null, records, failures: [refused] };
      }
      if (link.target.kind === 'page' && isHeadingLink(link.record, link.plan)) {
        records.set(ref, linkIssue('lostFragments', ref, revision, carried(issue)));
        input = assume(input, new Set([ref]), 'drop-fragment');
        continue;
      }
      if (link.plan.disposition !== 'inert') {
        records.set(ref, linkIssue('unresolvedLinks', ref, revision, carried(issue)));
        input = assume(input, new Set([ref]), 'inert-link');
        continue;
      }
    }
    // Anything left may be caused by an assumption; it is reported by the call that follows the decisions.
    return { input, prepared: null, records, failures: records.size === 0 ? [toPlanIssue(issue)] : [] };
  }
}

// ---------------------------------------------------------------------------------------------
// The bundle
// ---------------------------------------------------------------------------------------------

type Plan = ImportPlan | ImportTargetDraft;

function streamOf<K extends StreamKind>(input: PreparationInput, kind: K) {
  const { dir, manifest, signal } = input.bundle;
  return readRecords(dir, manifest.streams[STREAM_KINDS.indexOf(kind)] as (typeof manifest.streams)[number] & { kind: K }, signal);
}

/** Every revision with its links, in stream order, holding one link of lookahead. */
async function* revisionsWithLinks(input: PreparationInput): AsyncGenerator<{ record: RevisionRecord; links: LinkRecord[] }> {
  const links = streamOf(input, 'link')[Symbol.asyncIterator]();
  try {
    let link = await links.next();
    for await (const record of streamOf(input, 'revision')) {
      input.bundle.signal?.throwIfAborted();
      const own: LinkRecord[] = [];
      while (!link.done && link.value.revision === record.ref) {
        own.push(link.value);
        link = await links.next();
      }
      yield { record, links: own };
    }
  } finally {
    await links.return?.();
  }
}

/** A heading link whose fragment the other revision must still show once both are prepared. */
type Pending = Readonly<{ source: PlanRef; link: BundleRef<'link'>; target: BundleRef<'revision'>; anchorId: string; sourceId: string }>;

async function originsOf(
  input: PreparationInput,
  plan: Plan,
): Promise<{ targetOrigins: readonly string[]; backlinkOrigins: readonly string[]; includeLoopback: boolean } | null> {
  const accepted = plan.target;
  const facts = input.mode === 'plan' ? accepted : await input.target.readTargetFacts(accepted.originInputs.operator);
  const { backlinkOrigins, loopbackInternal } = facts.originInputs;
  const same = samePlanValue([backlinkOrigins, loopbackInternal], [accepted.originInputs.backlinkOrigins, accepted.originInputs.loopbackInternal]);
  return same ? { targetOrigins: facts.origins, backlinkOrigins, includeLoopback: loopbackInternal } : null;
}

export async function planImportBodies(input: PreparationInput): Promise<Contribution<{ revisions: readonly BodyContribution[]; links: readonly LinkPlan[] }>> {
  const { signal, manifest } = input.bundle;
  signal?.throwIfAborted();
  const plan: Plan = input.mode === 'plan' ? input.draft : input.accepted;
  const origins = await originsOf(input, plan);
  if (!origins) return { kind: 'issues', issues: [importIssue('target-changed', { field: 'originInputs' })], complete: false };

  const build = createBodyInputBuilder({
    source: manifest.source,
    bundleDigest: plan.bundleDigest,
    pages: plan.pages,
    people: plan.people,
    attachments: plan.attachments,
    links: plan.links,
    decisions: input.decisions,
    sourceAddressText: plan.sourceAddressText,
    ...origins,
  });
  const selected = new Map<string, SelectedRevisionPlan>();
  const currentOf = new Map<TargetId, BundleRef<'revision'>>();
  for (const revision of plan.revisions) {
    if (revision.selected !== true) continue;
    selected.set(revision.ref, revision);
    currentOf.set(revision.revisionId, revision.ref as BundleRef<'revision'>);
  }
  const currentRevision = new Map<string, BundleRef<'revision'>>();
  for (const page of plan.pages) {
    const current = page.currentRevisionId === null ? undefined : currentOf.get(page.currentRevisionId);
    if (current !== undefined) currentRevision.set(page.ref, current);
  }
  const linkPlans = new Map(plan.links.map((link) => [link.ref as string, link]));
  const planOf = (record: LinkRecord): LinkPlan => lookup(linkPlans, record.ref as string, 'link');
  const targetPageOf = (record: LinkRecord): string => (record.classification as { ref: string }).ref;

  // The revisions whose headings other revisions link to, and the diagnostics the selected links name.
  const targets = new Set<BundleRef<'revision'>>();
  const wanted = new Set<string>();
  for await (const record of streamOf(input, 'link')) {
    signal?.throwIfAborted();
    if (!selected.has(record.revision)) continue;
    if (record.classification.type === 'unresolved') wanted.add(record.classification.diagnostic);
    if (!isHeadingLink(record, planOf(record))) continue;
    const target = currentRevision.get(targetPageOf(record));
    if (target !== undefined && target !== record.revision) targets.add(target);
  }
  const diagnostics = new Map<string, ImportDiagnostic>();
  for await (const diagnostic of streamOf(input, 'diagnostic')) {
    signal?.throwIfAborted();
    if (wanted.has(diagnostic.id)) diagnostics.set(diagnostic.id, { ...diagnostic, message: '' });
  }

  const inputOf = (
    record: RevisionRecord | null,
    revisionPlan: SelectedRevisionPlan,
    links: readonly LinkRecord[],
    fragments: ReadonlyMap<BundleRef<'link'>, Fragment>,
  ): BodyPreparationInput =>
    build({
      revision: record,
      revisionPlan,
      links,
      diagnostics: links.flatMap((link) => (link.classification.type === 'unresolved' ? (diagnostics.get(link.classification.diagnostic) ?? []) : [])),
      fragments,
    });

  /** The headings a revision shows, prepared with no heading link and no stop on addresses; null when it cannot be. */
  const headingsOf = async (record: RevisionRecord, links: readonly LinkRecord[]): Promise<readonly ViewableHeadingAnchor[] | null> => {
    const revisionPlan = lookup(selected, record.ref as string, 'revision');
    const built = inputOf(record, revisionPlan, links, new Map());
    const headings = new Set<string>(built.links.filter((link) => isHeadingLink(link.record, link.plan)).map((link) => link.record.ref));
    const assumed = assume({ ...built, sourceAddressText: 'keep' }, headings, 'drop-fragment');
    return (await settle(assumed, droppedByDecision(built), new Map(), signal)).prepared?.viewableHeadingAnchors ?? null;
  };

  const anchors = new Map<string, readonly ViewableHeadingAnchor[] | null>();
  if (targets.size > 0) {
    for await (const { record, links } of revisionsWithLinks(input)) {
      if (targets.has(record.ref as BundleRef<'revision'>)) anchors.set(record.ref, await headingsOf(record, links));
    }
  }

  const revisions: BodyContribution[] = [];
  const issues: PlanIssue[] = [];
  const pending: Pending[] = [];
  const finalAnchors = new Map<string, readonly ViewableHeadingAnchor[]>();
  const unknown = new Set<PlanRef>();

  const prepareOne = async (record: RevisionRecord | null, revisionPlan: SelectedRevisionPlan, links: readonly LinkRecord[]) => {
    const ref = revisionPlan.ref;
    const headingLinks = record === null ? [] : links.filter((link) => isHeadingLink(link, planOf(link)));
    const fragments = new Map<BundleRef<'link'>, Fragment>();
    const dropped = new Set<string>();
    const lost = new Map<string, PlanIssue>();
    const own: Pending[] = [];

    if (record && headingLinks.length > 0) {
      let addresses = new Map<number, string>();
      if (headingLinks.some((link) => targetPageOf(link) === revisionPlan.pageRef)) {
        try {
          addresses = new Map(enumerateBodyDestinations(record.body).map((found) => [found.location.start, found.address]));
        } catch {
          // The preparation reports the body it cannot read.
        }
      }
      let selfHeadings: readonly ViewableHeadingAnchor[] | null | undefined;
      for (const link of headingLinks) {
        const page = targetPageOf(link);
        const ownAnchor = page === revisionPlan.pageRef && (addresses.get(link.location.start)?.startsWith('#') ?? false);
        const target = ownAnchor ? (ref as BundleRef<'revision'>) : currentRevision.get(page);
        let headings: readonly ViewableHeadingAnchor[] | null | undefined;
        if (target === ref) {
          if (selfHeadings === undefined) selfHeadings = anchors.has(ref) ? anchors.get(ref) : await headingsOf(record, links);
          headings = selfHeadings;
        } else headings = target === undefined ? undefined : anchors.get(target);
        if (!headings || target === undefined) {
          unknown.add(ref);
          dropped.add(link.ref);
          continue;
        }
        const sourceId = safeDecodeFragment(link.destination.fragment as string);
        const found = headings.find((heading) => heading.sourceId === sourceId);
        if (!found) {
          lost.set(link.ref, linkIssue('lostFragments', link.ref, ref));
          dropped.add(link.ref);
          continue;
        }
        fragments.set(link.ref, { anchorId: found.id, targetRevision: target });
        own.push({ source: ref, link: link.ref, target, anchorId: found.id, sourceId });
      }
    }

    const built = inputOf(record, revisionPlan, links, fragments);
    const settled = await settle(assume(built, dropped, 'drop-fragment'), droppedByDecision(built), lost, signal);
    const records = new Map(settled.records);
    const kept = new Set(settled.input.links.flatMap(({ record: link, plan: linkPlan }) => (linkPlan.disposition === 'rewrite' ? [link.ref as string] : [])));
    const prepared = settled.prepared;
    for (const item of own) {
      if (!kept.has(item.link)) continue;
      if (item.target !== ref) pending.push(item);
      else if (prepared && !prepared.viewableHeadingAnchors.some((heading) => heading.id === item.anchorId && heading.sourceId === item.sourceId)) {
        records.set(item.link, linkIssue('lostFragments', item.link, ref));
      }
    }
    // One at a time: spread arguments overflow the call stack on a body with very many links.
    for (const issue of records.values()) issues.push(issue);
    for (const issue of settled.failures) issues.push(issue);
    if (!prepared || records.size > 0 || settled.failures.length > 0) return;
    revisions.push(prepared.contribution);
    if (targets.has(ref as BundleRef<'revision'>)) finalAnchors.set(ref, prepared.viewableHeadingAnchors);
  };

  for await (const { record, links } of revisionsWithLinks(input)) {
    const revisionPlan = selected.get(record.ref);
    if (revisionPlan) await prepareOne(record, revisionPlan, links);
  }
  const helper = selected.get('helper/revision/root');
  if (helper) await prepareOne(null, helper, []);

  for (const item of pending) {
    const shown = finalAnchors.get(item.target);
    if (shown && !shown.some((heading) => heading.id === item.anchorId && heading.sourceId === item.sourceId)) {
      issues.push(linkIssue('lostFragments', item.link, item.source));
    }
  }
  // A revision whose headings are unknown reports its own failure; without one the result cannot be called complete.
  if (unknown.size > 0 && issues.length === 0) {
    for (const ref of unknown) issues.push(importIssue('preparation-rejected', { reason: 'provider-failure', refs: [ref] }));
  }
  if (issues.length > 0) return { kind: 'issues', issues, complete: unknown.size === 0 };
  return { kind: 'complete', value: { revisions, links: plan.links.filter((link) => link.disposition !== 'excluded-revision') } };
}

export const bodyProvider: NonNullable<ImportPlanProviders['bodies']> = { plan: planImportBodies, parse: parseBodyContributions };
