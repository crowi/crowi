/**
 * Turns one imported revision into the Markdown and metadata to be saved. A pure
 * value conversion: every id, date, target and consent comes in as an argument,
 * and nothing is read from or written to a database.
 */
import type { RevisionMetaShape } from '@crowi/api-contract';
import { isReservedChromeId, safeDecodeFragment } from '@crowi/api-contract/html-sanitizer';
import {
  type BundleRef,
  type BundleSource,
  canonicalJson,
  createCrowiProfileProcessor,
  type DateString,
  type Digest,
  enumerateBodyRewriteSites,
  IMPORT_LIMITS,
  ImportBundleError,
  type ImportDiagnostic,
  type LinkRecord,
  type RevisionRecord,
  sha256Hex,
  validateBodyDestinations,
} from '@crowi/import-contract';
import { runCoreMetadata } from 'src/renderer/pipeline';
import { metadataToRevisionMeta } from 'src/renderer/revision-meta';
import { REVISION_BSON_BUDGET_BYTES, validateRevisionBodyMetaBudget } from 'src/util/revision-size-guard';
import {
  type BodyPreparationCode,
  BodyPreparationFailure,
  type BodyPreparationIssue,
  EMPTY_BODY_TEXT,
  longestBacktickRun,
  push,
  rewriteImportedBody,
  secretSpellings,
  verifyBodyRewrite,
  verifyPreparedDestinations,
} from './body-rewrite';
import {
  type BodyContribution,
  BodyContributionSchema,
  computePlanDecisionScopeDigest,
  digestLinkDestination,
  IMPORT_PLAN_LIMITS,
  type LinkPlan,
  type PlanDecision,
  type PlanDecisionSubject,
  type PlanRef,
  type SelectedRevisionPlan,
  type TargetId,
} from './plan-types';

export { type BodyPreparationCode, BodyPreparationFailure, type BodyPreparationIssue } from './body-rewrite';

export type PlannedBodyTarget =
  | { kind: 'page'; ref: BundleRef<'page'>; path: string; fragment: null | { anchorId: string; targetRevision: BundleRef<'revision'> } }
  | { kind: 'person'; ref: BundleRef<'person'>; username: string }
  | { kind: 'attachment'; ref: BundleRef<'attachment'>; attachmentId: TargetId }
  | { kind: 'external'; url: string }
  | { kind: 'inert' };

export type BodyLinkInput = Readonly<{ record: LinkRecord; plan: LinkPlan; target: PlannedBodyTarget }>;

export type BodyPreparationInput = Readonly<{
  source: BundleSource;
  bundleDigest: Digest;
  /** `null` only for the planner's own helper revision. */
  revision: RevisionRecord | null;
  revisionPlan: SelectedRevisionPlan;
  pagePath: string;
  links: readonly BodyLinkInput[];
  diagnostics: readonly ImportDiagnostic[];
  decisions: readonly PlanDecision[];
  targetOrigins: readonly string[];
  backlinkOrigins: readonly string[];
  includeLoopback: boolean;
  sourceAddressText: 'stop' | 'keep';
}>;

export type ViewableHeadingAnchor = Readonly<{ id: string; sourceId: string | null }>;

export type PreparedImportedRevision = Readonly<{
  ref: PlanRef;
  revisionId: TargetId;
  pageRef: PlanRef;
  path: string;
  authorId: TargetId;
  createdAt: DateString;
  dateKnown: boolean;
  parentRevisionId: TargetId | null;
  sequence: number;
  body: string;
  format: 'markdown';
  contentType: 'markdown';
  type: 'snapshot';
  meta: RevisionMetaShape;
  /** For checking fragments; not saved. */
  viewableHeadingAnchors: readonly ViewableHeadingAnchor[];
  sourceBodyDigest: Digest;
  bodyConversion: SelectedRevisionPlan['bodyConversion'];
  links: readonly LinkPlan[];
  contribution: BodyContribution;
}>;

export type BodyPreparationResult = { kind: 'prepared'; revision: PreparedImportedRevision } | { kind: 'blocked'; issue: BodyPreparationIssue };

const HELPER_BODY_TEXT = '*This page contains imported pages.*\n';
const ORIGINAL_BODY_HEADER = '*This source revision could not be converted. The original text is shown below.*\n';

/** The codes for which keeping the original text is a way out. */
const ORIGINAL_BODY_CODES: ReadonlySet<BodyPreparationCode> = new Set<BodyPreparationCode>([
  'body-rewrite-mismatch',
  'body-prepare-failed',
  'import.link.parse_failed',
  'import.link.unlocated_destination',
  'body-too-large',
  'body-meta-too-large',
]);

const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');
const digestOf = (text: string): Digest => sha256Hex(Buffer.from(text, 'utf8'));
const canonical = (value: unknown): Buffer =>
  canonicalJson(value as Parameters<typeof canonicalJson>[0], IMPORT_PLAN_LIMITS.planBytes, IMPORT_PLAN_LIMITS.planJsonNodes);

function fail(code: BodyPreparationCode, revision: PlanRef, extra: Omit<BodyPreparationIssue, 'code' | 'revision'> = {}): never {
  throw new BodyPreparationFailure({ code, revision, ...extra });
}

function checkBodySize(body: string, revision: PlanRef): void {
  const observed = bytesOf(body);
  if (observed > IMPORT_LIMITS.bodyBytes) fail('body-too-large', revision, { observed, limit: IMPORT_LIMITS.bodyBytes });
}

// ---------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------

type Decisions = ReadonlyMap<string, readonly PlanDecision[]>;

/** The decisions by id, so that looking one up per link does not walk them all. */
function decisionsById(decisions: readonly PlanDecision[]): Decisions {
  const index = new Map<string, PlanDecision[]>();
  for (const decision of decisions) push(index, decision.id, decision);
  return index;
}

/** Whether a decision of the plan was made for exactly this subject, action and evidence. */
function decided(
  input: BodyPreparationInput,
  decisions: Decisions,
  subject: PlanDecisionSubject,
  ref: PlanRef,
  action: string,
  id: string,
  evidence: Parameters<typeof computePlanDecisionScopeDigest>[4],
): boolean {
  const matches = (decisions.get(id) ?? []).filter((decision) => decision.subject === subject && decision.ref === ref && decision.action === action);
  if (matches.length === 0) return false;
  const scopeDigest = computePlanDecisionScopeDigest(input.bundleDigest, subject, ref, action, evidence);
  return matches.some((decision) => decision.scopeDigest === scopeDigest);
}

const revisionDecided = (
  input: BodyPreparationInput,
  decisions: Decisions,
  subject: 'empty-body' | 'original-body',
  action: string,
  bodySha256: Digest,
): boolean => decided(input, decisions, subject, input.revisionPlan.ref, action, `${subject}:${input.revisionPlan.ref}:${action}`, [bodySha256]);

function linkDecided(
  input: BodyPreparationInput,
  decisions: Decisions,
  link: BodyLinkInput,
  action: 'inert-link' | 'drop-fragment',
  diagnostic: ImportDiagnostic | null,
): boolean {
  const { record } = link;
  const evidence = diagnostic && [
    diagnostic.id,
    diagnostic.scope,
    diagnostic.sourceRef ?? null,
    diagnostic.location ?? null,
    diagnostic.sourceLocation === undefined ? null : digestOf(diagnostic.sourceLocation),
    diagnostic.conversion ? digestOf(diagnostic.conversion.policy) : null,
  ];
  return decided(input, decisions, 'link', record.ref, action, diagnostic ? diagnostic.id : `link:${record.ref}:${action}`, [
    digestLinkDestination(record),
    record.location,
    evidence,
  ]);
}

/** The diagnostic of an unresolved link, after the plan is checked against the sealed record. */
function checkRecord(
  input: BodyPreparationInput,
  revision: RevisionRecord,
  link: BodyLinkInput,
  diagnostics: ReadonlyMap<string, ImportDiagnostic>,
): ImportDiagnostic | null {
  const { record, plan } = link;
  const ref = input.revisionPlan.ref;
  const at = { link: record.ref, offset: record.location.start };
  const mismatch = (): never => fail('body-input-mismatch', ref, at);
  const { classification, location } = record;
  const sameLocation = (other: LinkRecord['location'] | undefined): boolean =>
    other !== undefined && other.start === location.start && other.end === location.end && other.unit === location.unit;
  if (
    plan.ref !== record.ref ||
    plan.revision !== revision.ref ||
    !sameLocation(plan.location) ||
    plan.classification !== classification.type ||
    plan.disposition === 'excluded-revision' ||
    plan.destinationDigest !== digestLinkDestination(record)
  ) {
    mismatch();
  }
  if (classification.type === 'source' && plan.targetRef !== classification.ref) mismatch();
  if (classification.type !== 'unresolved') {
    if (plan.diagnosticId !== null) mismatch();
    return null;
  }
  const diagnostic = diagnostics.get(classification.diagnostic);
  if (
    plan.targetRef !== null ||
    plan.diagnosticId !== classification.diagnostic ||
    !diagnostic ||
    diagnostic.sourceRef !== revision.ref ||
    !sameLocation(diagnostic.location) ||
    diagnostic.disposition !== 'requires-decision'
  ) {
    mismatch();
  }
  return diagnostic as ImportDiagnostic;
}

/** The target fits the classification, and every loss it brings was approved. */
function checkTarget(
  input: BodyPreparationInput,
  decisions: Decisions,
  revision: RevisionRecord,
  link: BodyLinkInput,
  diagnostic: ImportDiagnostic | null,
): void {
  const { record, plan, target } = link;
  const ref = input.revisionPlan.ref;
  const refuse = (): never =>
    fail('link-decision-missing', ref, { link: record.ref, offset: record.location.start, ...(diagnostic ? { diagnosticId: diagnostic.id } : {}) });

  if (plan.disposition === 'inert') {
    if (target.kind !== 'inert' || !linkDecided(input, decisions, link, 'inert-link', diagnostic)) refuse();
    return;
  }
  if (record.classification.type === 'unresolved') refuse();
  if (plan.disposition === 'retain-external') {
    if (target.kind !== 'external' || record.classification.type !== 'external' || target.url !== record.classification.url) refuse();
    return;
  }

  if (target.kind === 'external' || target.kind === 'inert') return refuse();
  if (target.ref !== plan.targetRef || !target.ref.startsWith(`${target.kind}/`)) refuse();
  if (target.kind === 'page' && target.ref === revision.page && target.path !== input.pagePath) fail('body-input-mismatch', ref, { link: record.ref });

  const sourceFragment = Boolean(record.destination.fragment);
  const fragment = target.kind === 'page' ? target.fragment : null;
  if (fragment && (!sourceFragment || fragment.anchorId === '' || isReservedChromeId(fragment.anchorId))) refuse();
  if (plan.disposition === 'rewrite' && sourceFragment && !fragment) refuse();
  if (plan.disposition === 'drop-fragment' && (fragment || !linkDecided(input, decisions, link, 'drop-fragment', diagnostic))) refuse();
}

function checkRevision(input: BodyPreparationInput, revision: RevisionRecord): void {
  const plan = input.revisionPlan;
  const mismatch = (): never => fail('body-input-mismatch', plan.ref);
  const digest = digestOf(revision.body);
  if (
    plan.bodyConversion === 'helper' ||
    !plan.selected ||
    revision.ref !== plan.ref ||
    revision.page !== plan.pageRef ||
    revision.ordinal !== plan.sourceOrdinal ||
    revision.bodySha256 !== digest ||
    plan.sourceBodyDigest !== digest ||
    plan.sourceBodyBytes !== bytesOf(revision.body)
  ) {
    mismatch();
  }
  // A source date in the future is planned as unknown; the reverse would invent a date.
  if (plan.dateKnown && (!revision.dateKnown || revision.date !== plan.createdAt)) mismatch();

  const refs = new Set<string>();
  let previous = -1;
  for (const { record } of input.links) {
    if (record.revision !== revision.ref || refs.has(record.ref) || record.location.start <= previous) mismatch();
    refs.add(record.ref);
    previous = record.location.start;
  }
}

// ---------------------------------------------------------------------------------------------
// The conversions
// ---------------------------------------------------------------------------------------------

interface Converted {
  body: string;
  meta: RevisionMetaShape;
  viewableHeadingAnchors: readonly ViewableHeadingAnchor[];
  sourceAddressesKept: number;
}

function checkMetaBudget(body: string, meta: RevisionMetaShape, ref: PlanRef): void {
  const budget = validateRevisionBodyMetaBudget(body, meta);
  if (!budget.withinBudget) fail('body-meta-too-large', ref, { observed: budget.bytes, limit: REVISION_BSON_BUDGET_BYTES });
}

function metaOf(body: string, ref: PlanRef): RevisionMetaShape {
  const meta = metadataToRevisionMeta(runCoreMetadata(body));
  checkMetaBudget(body, meta, ref);
  return meta;
}

const fixedText = (body: string, ref: PlanRef): Converted => ({ body, meta: metaOf(body, ref), viewableHeadingAnchors: [], sourceAddressesKept: 0 });

const originalForm = (original: string): { body: string; fence: string } => {
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(original) + 1));
  return { body: `${ORIGINAL_BODY_HEADER}\n${fence}\n${original}\n${fence}\n`, fence };
};

/** The body is the fixed sentence and one code block holding the source text byte for byte. */
function keepOriginal(input: BodyPreparationInput, original: string): Converted {
  const ref = input.revisionPlan.ref;
  const { body, fence } = originalForm(original);
  checkBodySize(body, ref);

  const head = `${ORIGINAL_BODY_HEADER}\n${fence}\n`;
  const tail = `\n${fence}\n`;
  const mismatch = (): never => fail('body-rewrite-mismatch', ref);
  if (body.slice(head.length, body.length - tail.length) !== original) mismatch();
  for (const profile of original.includes('$') ? (['core', 'katex'] as const) : (['core'] as const)) {
    const blocks = createCrowiProfileProcessor(profile).parse(body).children;
    const [paragraph, code] = blocks;
    if (
      blocks.length !== 2 ||
      paragraph.type !== 'paragraph' ||
      code.type !== 'code' ||
      code.lang ||
      code.position?.start.offset !== ORIGINAL_BODY_HEADER.length + 1 ||
      code.position?.end.offset !== body.length - 1
    ) {
      mismatch();
    }
  }
  return { ...fixedText(body, ref), sourceAddressesKept: input.links.filter((link) => secretSpellings(link.record).length > 0).length };
}

/** A fragment into this very revision must name a heading that is shown, and the same heading as before. */
function checkOwnFragments(
  input: BodyPreparationInput,
  revision: RevisionRecord,
  originalIds: ReadonlySet<string>,
  anchors: readonly ViewableHeadingAnchor[],
): void {
  const byId = new Map(anchors.map((anchor) => [anchor.id, anchor]));
  for (const { record, target } of input.links) {
    if (target.kind !== 'page' || !target.fragment || target.fragment.targetRevision !== revision.ref) continue;
    const anchor = byId.get(target.fragment.anchorId);
    const source = safeDecodeFragment(record.destination.fragment ?? '');
    if (!anchor || (originalIds.has(source) && anchor.sourceId !== source)) {
      fail('link-decision-missing', input.revisionPlan.ref, { link: record.ref, offset: record.location.start });
    }
  }
}

function rewrite(input: BodyPreparationInput, revision: RevisionRecord): Converted {
  const ref = input.revisionPlan.ref;
  const inventory = enumerateBodyRewriteSites(revision.body);
  const rewritten = rewriteImportedBody(input, inventory);
  checkBodySize(rewritten.body, ref);
  const candidates = verifyBodyRewrite(revision.body, inventory, rewritten);
  const meta = metadataToRevisionMeta(runCoreMetadata(rewritten.body));
  verifyPreparedDestinations(input, rewritten, meta);

  const byId = new Map(candidates.map((anchor) => [anchor.id, anchor]));
  const viewableHeadingAnchors = (meta.toc ?? []).flatMap(({ anchorId }) => byId.get(anchorId) ?? []);
  const originalIds = new Set(inventory.rendered.flatMap((entry) => entry.headingId ?? []));
  checkOwnFragments(input, revision, originalIds, viewableHeadingAnchors);

  checkMetaBudget(rewritten.body, meta, ref);
  return { body: rewritten.body, meta, viewableHeadingAnchors, sourceAddressesKept: rewritten.sourceAddressesKept };
}

function convert(input: BodyPreparationInput, decisions: Decisions): Converted {
  const { revision, revisionPlan: plan } = input;
  const ref = plan.ref;
  const mismatch = (): never => fail('body-input-mismatch', ref);

  if (revision === null) {
    if (
      plan.ref !== 'helper/revision/root' ||
      plan.bodyConversion !== 'helper' ||
      !plan.selected ||
      plan.sourceBodyDigest !== digestOf(HELPER_BODY_TEXT) ||
      plan.sourceBodyBytes !== bytesOf(HELPER_BODY_TEXT) ||
      input.links.length > 0
    ) {
      mismatch();
    }
    return fixedText(HELPER_BODY_TEXT, ref);
  }

  checkBodySize(revision.body, ref);
  checkRevision(input, revision);
  const conversion = revision.body.length === 0 ? 'empty' : revision.body.trim().length === 0 ? 'whitespace' : 'none';
  if (plan.bodyConversion !== conversion || (conversion !== 'none' && input.links.length > 0)) mismatch();
  validateBodyDestinations(
    revision,
    input.links.map((link) => link.record),
  );

  const original = revisionDecided(input, decisions, 'original-body', 'keep-original', revision.bodySha256);
  if (original && conversion !== 'none') mismatch();
  const diagnostics = new Map(input.diagnostics.map((diagnostic) => [diagnostic.id, diagnostic]));
  for (const link of input.links) {
    const diagnostic = checkRecord(input, revision, link, diagnostics);
    if (!original) checkTarget(input, decisions, revision, link, diagnostic);
    else if (link.plan.disposition !== 'inert' || link.target.kind !== 'inert' || !linkDecided(input, decisions, link, 'inert-link', diagnostic)) mismatch();
  }

  if (original) return keepOriginal(input, revision.body);
  if (conversion === 'none') return rewrite(input, revision);
  if (!revisionDecided(input, decisions, 'empty-body', 'accept-empty-body', revision.bodySha256)) fail('empty-body-decision', ref);
  return fixedText(EMPTY_BODY_TEXT, ref);
}

// ---------------------------------------------------------------------------------------------
// The entry point and the plan contribution
// ---------------------------------------------------------------------------------------------

function contributionOf(input: BodyPreparationInput, converted: Converted): BodyContribution {
  return {
    ref: input.revisionPlan.ref,
    bodySha256: digestOf(converted.body),
    bodyBytes: bytesOf(converted.body),
    metadataWithinBudget: true,
    metaSha256: digestOf(JSON.stringify(converted.meta)),
    includeLoopback: input.includeLoopback,
    backlinkOriginsSha256: sha256Hex(canonical(input.backlinkOrigins)),
    fragments: input.links.flatMap(({ record, plan, target }) =>
      plan.disposition === 'rewrite' && target.kind === 'page' && target.fragment
        ? [{ link: record.ref, anchorId: target.fragment.anchorId, targetRevision: target.fragment.targetRevision }]
        : [],
    ),
    sourceAddressesKept: converted.sourceAddressesKept,
  };
}

/** Whether the operator can still import this revision by keeping its original text. */
function originalBodyAvailable(input: BodyPreparationInput, decisions: Decisions): boolean {
  const { revision, revisionPlan } = input;
  if (!revision || revisionPlan.bodyConversion !== 'none' || revision.body.trim() === '') return false;
  if (revisionDecided(input, decisions, 'original-body', 'keep-original', revision.bodySha256)) return false;
  return bytesOf(originalForm(revision.body).body) <= IMPORT_LIMITS.bodyBytes;
}

function issueOf(input: BodyPreparationInput, decisions: Decisions, error: unknown): BodyPreparationIssue {
  const revision = input.revisionPlan.ref;
  let issue: BodyPreparationIssue;
  if (error instanceof BodyPreparationFailure) issue = { ...error.issue, revision };
  else if (error instanceof ImportBundleError) {
    issue = { code: error.code, revision, ...(typeof error.context.offset === 'number' ? { offset: error.context.offset } : {}) };
  } else issue = { code: 'body-prepare-failed', revision };
  if (!ORIGINAL_BODY_CODES.has(issue.code)) return issue;
  return { ...issue, originalBodyAvailable: originalBodyAvailable(input, decisions) };
}

export async function prepareImportedRevision(input: BodyPreparationInput): Promise<BodyPreparationResult> {
  let decisions: Decisions = new Map();
  try {
    decisions = decisionsById(input.decisions);
    const converted = convert(input, decisions);
    const { revisionPlan: plan } = input;
    return {
      kind: 'prepared',
      revision: {
        ref: plan.ref,
        revisionId: plan.revisionId,
        pageRef: plan.pageRef,
        path: input.pagePath,
        authorId: plan.authorId,
        createdAt: plan.createdAt,
        dateKnown: plan.dateKnown,
        parentRevisionId: plan.parentRevisionId,
        sequence: plan.sequence,
        body: converted.body,
        format: 'markdown',
        contentType: 'markdown',
        type: 'snapshot',
        meta: converted.meta,
        viewableHeadingAnchors: converted.viewableHeadingAnchors,
        sourceBodyDigest: plan.sourceBodyDigest,
        bodyConversion: plan.bodyConversion,
        links: input.links.map((link) => link.plan),
        contribution: contributionOf(input, converted),
      },
    };
  } catch (error) {
    return { kind: 'blocked', issue: issueOf(input, decisions, error) };
  }
}

export function matchesPreparedBody(prepared: PreparedImportedRevision, accepted: BodyContribution, acceptedLinks: readonly LinkPlan[]): boolean {
  const same = (a: unknown, b: unknown): boolean => canonical(a).equals(canonical(b));
  if (!same(prepared.contribution, accepted) || !same(prepared.links, acceptedLinks)) return false;
  const rewritten = new Map<string, number>();
  for (const { ref, disposition } of acceptedLinks) if (disposition === 'rewrite') rewritten.set(ref, (rewritten.get(ref) ?? 0) + 1);
  return accepted.fragments.every(({ link }) => rewritten.get(link) === 1);
}

export function parseBodyContributions(value: unknown): BodyContribution[] {
  const contributions = BodyContributionSchema.array().parse(value);
  for (const { bodyBytes, fragments } of contributions) {
    const links = new Set(fragments.map((fragment) => fragment.link));
    if (
      !Number.isSafeInteger(bodyBytes) ||
      bodyBytes <= 0 ||
      bodyBytes > IMPORT_LIMITS.bodyBytes ||
      links.size !== fragments.length ||
      fragments.some(({ anchorId }) => anchorId === '' || isReservedChromeId(anchorId))
    ) {
      throw new Error('Invalid body contribution.');
    }
  }
  return contributions;
}
