/**
 * What the sealed bundle holds and which decisions the mapping file has to make about it (C2). Every item that needs a
 * decision is listed once from the records, so that an exception can be checked against all of them before any is used.
 */
import {
  type AttachmentRecord,
  type BundleManifest,
  type BundleRef,
  canonicalJson,
  type DateString,
  type DiagnosticId,
  type Digest,
  type ImportDiagnostic,
  type ImportExpectedAccess,
  indexEntryCharge,
  type JsonValue,
  type LinkRecord,
  type PageRecord,
  type PersonRecord,
  type RefKind,
  readRecords,
  STREAM_KINDS,
  type StreamKind,
  sha256Hex,
  type ValidationDiagnosticSummary,
} from '@crowi/import-contract';
import { classifyImportBody, compareUtf8, groupBy } from './plan-allocation';
import {
  type AcceptKinds,
  computePlanDecisionScopeDigest,
  digestLinkDestination,
  type ExceptionAction,
  type HistorySelection,
  IMPORT_PLAN_LIMITS,
  type ImportMappingFile,
  type MappingException,
  type MissingAuthor,
  type PlanCode,
  type PlanDecision,
  type PlanIssue,
  type PlanRef,
  type TargetFacts,
} from './plan-types';

export type SourceRevision = Readonly<{
  ref: BundleRef<'revision'>;
  page: BundleRef<'page'>;
  author: BundleRef<'person'> | null;
  ordinal: number;
  date: DateString | null;
  dateKnown: boolean;
  current: boolean;
  historyGap: readonly DiagnosticId[];
  /** Null when the record has none, which is not the same as a record whose expected value is unknown. */
  historicalAccess: Readonly<{ expectedAccess: ImportExpectedAccess | null }> | null;
  sourceBodyDigest: Digest;
  sourceBodyBytes: number;
  bodyConversion: 'none' | 'empty' | 'whitespace';
}>;

export type SourceDiagnostic = Readonly<Omit<ImportDiagnostic, 'message'>>;

export type SourceBundle = Readonly<{
  manifest: BundleManifest;
  bundleDigest: Digest;
  refs: ReadonlyMap<BundleRef, RefKind>;
  persons: readonly Readonly<Pick<PersonRecord, 'ref' | 'displayName' | 'email' | 'username'>>[];
  roles: readonly Readonly<{ ref: BundleRef<'role'>; name: string }>[];
  memberships: readonly Readonly<{ ref: BundleRef<'roleMembership'>; person: BundleRef<'person'>; role: BundleRef<'role'> }>[];
  pages: ReadonlyMap<BundleRef<'page'>, PageRecord>;
  revisions: ReadonlyMap<BundleRef<'revision'>, SourceRevision>;
  attachments: ReadonlyMap<
    BundleRef<'attachment'>,
    Readonly<Pick<AttachmentRecord, 'ref' | 'page' | 'author' | 'filename' | 'declaredMime' | 'size' | 'sha256'>>
  >;
  /** The expected access of the policy of each page and attachment. */
  policies: ReadonlyMap<BundleRef, ImportExpectedAccess | null>;
  /** In the order of the link stream. */
  links: ReadonlyMap<BundleRef<'link'>, LinkRecord>;
  diagnostics: ReadonlyMap<DiagnosticId, SourceDiagnostic>;
}>;

export type Charge = (bytes: number) => void;

/** Every stream to its end; a revision body is classified and dropped. */
export async function loadSourceBundle(
  dir: string,
  manifest: BundleManifest,
  bundleDigest: Digest,
  charge: Charge,
  signal?: AbortSignal,
): Promise<SourceBundle> {
  const refs = new Map<BundleRef, RefKind>();
  const persons: SourceBundle['persons'][number][] = [];
  const roles: SourceBundle['roles'][number][] = [];
  const memberships: SourceBundle['memberships'][number][] = [];
  const pages = new Map<BundleRef<'page'>, PageRecord>();
  const revisions = new Map<BundleRef<'revision'>, SourceRevision>();
  const attachments = new Map<BundleRef<'attachment'>, SourceBundle['attachments'] extends ReadonlyMap<unknown, infer V> ? V : never>();
  const policies = new Map<BundleRef, ImportExpectedAccess | null>();
  const links = new Map<BundleRef<'link'>, LinkRecord>();
  const diagnostics = new Map<DiagnosticId, SourceDiagnostic>();

  const stream = <K extends StreamKind>(kind: K) =>
    readRecords(dir, manifest.streams[STREAM_KINDS.indexOf(kind)] as (typeof manifest.streams)[number] & { kind: K }, signal);
  const held = (...strings: string[]) => {
    signal?.throwIfAborted();
    charge(indexEntryCharge(...strings));
  };
  const see = (ref: BundleRef, kind: RefKind) => {
    held(ref);
    refs.set(ref, kind);
  };

  for await (const { ref, displayName, email, username } of stream('person')) {
    see(ref, 'person');
    held(displayName, email ?? '', username ?? '');
    persons.push({ ref, displayName, email, username });
  }
  for await (const { ref, name } of stream('role')) {
    see(ref, 'role');
    held(name);
    roles.push({ ref, name });
  }
  for await (const { ref, person, role } of stream('roleMembership')) {
    see(ref, 'roleMembership');
    held(person, role);
    memberships.push({ ref, person, role });
  }
  for await (const page of stream('page')) {
    see(page.ref, 'page');
    held(page.title, ...page.pathCandidate);
    pages.set(page.ref, page);
  }
  for await (const record of stream('revision')) {
    const { ref, page, author, ordinal, date, dateKnown, current, historyGap, historicalAccess, body } = record;
    see(ref, 'revision');
    held(page, author ?? '');
    revisions.set(ref, {
      ref,
      page,
      author,
      ordinal,
      date,
      dateKnown,
      current,
      historyGap: historyGap ?? [],
      historicalAccess: historicalAccess && { expectedAccess: historicalAccess.expectedAccess },
      ...classifyImportBody(body),
    });
  }
  for await (const { ref, subject, expectedAccess } of stream('policy')) {
    see(ref, 'policy');
    held(subject);
    policies.set(subject, expectedAccess);
  }
  for await (const { ref, page, author, filename, declaredMime, size, sha256 } of stream('attachment')) {
    see(ref, 'attachment');
    held(page, filename, declaredMime ?? '', sha256);
    attachments.set(ref, { ref, page, author, filename, declaredMime, size, sha256 });
  }
  for await (const link of stream('link')) {
    see(link.ref, 'link');
    held(link.revision, link.expectedText, link.destination.raw);
    links.set(link.ref, link);
  }
  for await (const { message: _message, ...diagnostic } of stream('diagnostic')) {
    held(diagnostic.id, diagnostic.code, diagnostic.sourceRef ?? '', diagnostic.sourceLocation ?? '');
    diagnostics.set(diagnostic.id, diagnostic);
  }
  return { manifest, bundleDigest, refs, persons, roles, memberships, pages, revisions, attachments, policies, links, diagnostics };
}

/** The part of a required diagnostic a decision's scope digest binds it to. */
export function planDiagnosticEvidence(diagnostic: ValidationDiagnosticSummary): JsonValue {
  const { id, scope, sourceRef, location, sourceLocationDigest, conversionPolicyDigest } = diagnostic;
  return [
    id,
    scope,
    sourceRef ?? null,
    location ? { start: location.start, end: location.end, unit: location.unit } : null,
    sourceLocationDigest ?? null,
    conversionPolicyDigest ?? null,
  ];
}

/** The part of a diagnostic record the report of a validation keeps, which is what a scope digest binds to. */
export function diagnosticSummary(diagnostic: SourceDiagnostic): ValidationDiagnosticSummary {
  const { id, code, severity, disposition, decisionScope, subject, scope, sourceRef, location, sourceLocation, conversion } = diagnostic;
  return {
    id,
    code,
    severity,
    disposition,
    decisionScope,
    subject,
    scope,
    ...(sourceRef !== undefined && { sourceRef }),
    ...(location !== undefined && { location }),
    ...(sourceLocation !== undefined && { sourceLocationDigest: sha256Hex(Buffer.from(sourceLocation, 'utf8')) }),
    ...(conversion && { conversionPolicyDigest: sha256Hex(Buffer.from(conversion.policy, 'utf8')) }),
  };
}

export const diagnosticEvidence = (diagnostic: SourceDiagnostic): JsonValue => planDiagnosticEvidence(diagnosticSummary(diagnostic));

export const requiresPlanDecision = (diagnostic: SourceDiagnostic): boolean =>
  diagnostic.disposition === 'requires-decision' && diagnostic.decisionScope === 'target-plan';

export const isAccessDiagnostic = (diagnostic: SourceDiagnostic): boolean => diagnostic.subject === 'permission' || diagnostic.subject === 'history-access';

// ---------------------------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------------------------

export type ItemKind = keyof AcceptKinds;

/** One thing the operator has to decide. */
export type Item = Readonly<{
  kind: ItemKind;
  /** What an exception with `ref` names. */
  ref: PlanRef;
  /** What an exception with `diagnostic` names, and the diagnostics the decision settles. */
  diagnostics: readonly SourceDiagnostic[];
  /** Set when the item exists only while this revision is imported. */
  revision: BundleRef<'revision'> | null;
}>;

/** Whether an external address may stay on its link: http(s), no credentials, outside this wiki. */
export function externalStays(url: string, target: Pick<TargetFacts, 'origins' | 'originInputs'>): boolean {
  if (!/^https?:\/\/[^/?#]/i.test(url)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!parsed.hostname || parsed.username !== '' || parsed.password !== '') return false;
  if (target.origins.includes(parsed.origin)) return false;
  return !(target.originInputs.loopbackInternal && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]'));
}

const lossy = (diagnostic: SourceDiagnostic): boolean => diagnostic.conversion !== undefined && diagnostic.conversion.kind !== 'preserved';

export type ItemUniverse = Readonly<{
  items: readonly Item[];
  /** Required diagnostics no rule can judge. */
  unclassified: readonly SourceDiagnostic[];
}>;

/**
 * Every item of the bundle, including those of past revisions. A missing-record diagnostic that says nothing but that
 * someone or a parent is missing is settled by the author and parent rows, not by a conversion approval.
 */
export function listItems(bundle: SourceBundle, target: Pick<TargetFacts, 'origins' | 'originInputs'>): ItemUniverse {
  const required = [...bundle.diagnostics.values()].filter(requiresPlanDecision).filter((diagnostic) => !isAccessDiagnostic(diagnostic));
  const gaps = new Set([...bundle.revisions.values()].flatMap((revision) => revision.historyGap));

  const missingParent = (ref: string) => bundle.pages.get(ref as BundleRef<'page'>)?.parentMissing === true;
  const missingAuthor = (ref: string): boolean => {
    const page = bundle.pages.get(ref as BundleRef<'page'>);
    if (page) return page.creator === null;
    const owner = bundle.revisions.get(ref as BundleRef<'revision'>) ?? bundle.attachments.get(ref as BundleRef<'attachment'>);
    return owner !== undefined && owner.author === null;
  };
  const pure = (diagnostic: SourceDiagnostic): boolean =>
    diagnostic.subject === 'other' &&
    diagnostic.scope === 'entity' &&
    diagnostic.information === 'missing' &&
    !lossy(diagnostic) &&
    !gaps.has(diagnostic.id) &&
    diagnostic.sourceRef !== undefined &&
    (missingParent(diagnostic.sourceRef) || missingAuthor(diagnostic.sourceRef));

  const sorted = [...required].sort((a, b) => compareUtf8(a.id, b.id));
  const attached = groupBy(sorted.filter(pure), (diagnostic) => diagnostic.sourceRef as string);
  const items: Item[] = [];
  const add = (kind: ItemKind, ref: PlanRef, diagnostics: readonly SourceDiagnostic[] = [], revision: BundleRef<'revision'> | null = null) =>
    items.push({ kind, ref, diagnostics, revision });

  for (const page of bundle.pages.values()) {
    if (page.parentMissing) add('missingParents', page.ref, attached.get(page.ref) ?? []);
    if (page.creator === null) add('missingAuthors', page.ref, attached.get(page.ref) ?? []);
  }
  for (const revision of bundle.revisions.values()) {
    const scoped = revision.current ? null : revision.ref;
    if (revision.author === null) add('missingAuthors', revision.ref, attached.get(revision.ref) ?? [], scoped);
    if (revision.bodyConversion !== 'none') add('emptyBodies', revision.ref, [], revision.ref);
  }
  for (const attachment of bundle.attachments.values()) {
    if (attachment.author === null) add('missingAuthors', attachment.ref, attached.get(attachment.ref) ?? []);
  }

  const linkDiagnostics = new Set<DiagnosticId>();
  for (const link of bundle.links.values()) {
    const { classification, destination, ref, revision } = link;
    if (classification.type === 'unresolved') {
      const diagnostic = bundle.diagnostics.get(classification.diagnostic);
      linkDiagnostics.add(classification.diagnostic);
      add('unresolvedLinks', ref, diagnostic ? [diagnostic] : [], revision);
    } else if (classification.type === 'external') {
      if (!externalStays(classification.url, target)) add('unresolvedLinks', ref, [], revision);
    } else if (destination.fragment && !classification.ref.startsWith('page/')) {
      add('lostFragments', ref, [], revision);
    }
  }

  const unclassified: SourceDiagnostic[] = [];
  for (const diagnostic of sorted) {
    if (pure(diagnostic)) continue;
    const { subject, sourceRef } = diagnostic;
    if (subject === 'link') {
      if (!linkDiagnostics.has(diagnostic.id)) unclassified.push(diagnostic);
      continue;
    }
    if (subject !== 'body-conversion' && subject !== 'other' && subject !== 'omitted-page-data') {
      unclassified.push(diagnostic);
      continue;
    }
    const owner = sourceRef?.startsWith('revision/') && !gaps.has(diagnostic.id) ? (sourceRef as BundleRef<'revision'>) : null;
    add(subject === 'omitted-page-data' ? 'omittedData' : 'conversionLosses', (sourceRef ?? diagnostic.id) as PlanRef, [diagnostic], owner);
  }
  return { items, unclassified };
}

// ---------------------------------------------------------------------------------------------
// Exceptions
// ---------------------------------------------------------------------------------------------

const WORD_KINDS: Record<string, readonly ItemKind[]> = {
  text: ['unresolvedLinks'],
  drop: ['lostFragments'],
  note: ['emptyBodies'],
  root: ['missingParents'],
  accept: ['conversionLosses', 'omittedData'],
  keep: ['sourceAddresses'],
};

const PERSON_ACTION = (action: ExceptionAction): action is MissingAuthor => action === 'missing-person' || action.startsWith('person/');

function fits(action: ExceptionAction, kind: ItemKind): boolean {
  if (action === 'original') return false;
  if (action === 'stop') return true;
  if (PERSON_ACTION(action)) return kind === 'missingAuthors';
  return WORD_KINDS[action]?.includes(kind) ?? false;
}

export type Resolution = Readonly<{ state: 'approved'; value: string } | { state: 'stopped' } | { state: 'undecided' }>;

export type Issue = (code: PlanCode, extra?: Partial<Omit<PlanIssue, 'code'>>) => PlanIssue;

/** The exceptions of a mapping file, indexed by what they name, and which of them decided something. */
export class Selectors {
  private readonly byRef = new Map<string, [MappingException, number][]>();
  private readonly byDiagnostic = new Map<string, [MappingException, number][]>();
  readonly used = new Set<MappingException>();

  constructor(readonly mapping: ImportMappingFile) {
    (mapping.except ?? []).forEach((exception, position) => {
      const [index, key] = exception.ref !== undefined ? [this.byRef, exception.ref] : [this.byDiagnostic, exception.diagnostic as string];
      const list = index.get(key);
      if (list) list.push([exception, position]);
      else index.set(key, [[exception, position]]);
    });
  }

  /** The exceptions that could decide an item, with their position in the file. */
  matching(item: Item): [MappingException, number][] {
    const candidates = [...(this.byRef.get(item.ref) ?? []), ...item.diagnostics.flatMap((diagnostic) => this.byDiagnostic.get(diagnostic.id) ?? [])];
    return candidates.filter(([exception]) => fits(exception.action, item.kind)).sort((a, b) => a[1] - b[1]);
  }

  /**
   * What the file says about one item: its exception, or the default approval of its kind. An exception of `stop`
   * cancels the approval, except on an address, where keeping or stopping is the value itself.
   */
  resolve(item: Item, mark = true): Resolution {
    const [match] = this.matching(item);
    if (match) {
      const [exception] = match;
      if (mark) this.used.add(exception);
      if (exception.action === 'stop' && item.kind !== 'sourceAddresses') return { state: 'stopped' };
      return { state: 'approved', value: exception.action };
    }
    const accepted = this.mapping.accept?.[item.kind];
    return accepted === undefined ? { state: 'undecided' } : { state: 'approved', value: accepted };
  }

  /**
   * Refuses an exception whose selector names more than one kind, or two diagnostics of one kind, two exceptions on
   * one item, and one that would settle an access decision.
   */
  check(items: readonly Item[], diagnostics: ReadonlyMap<DiagnosticId, SourceDiagnostic>, issue: Issue): PlanIssue[] {
    const issues: PlanIssue[] = [];
    const invalid = (position: number, reason: string) => issues.push(issue('decision-invalid', { field: `except.${position}`, reason }));
    const byRef = groupBy(items, (item) => item.ref as string);
    const byDiagnostic = new Map<DiagnosticId, Item[]>();
    for (const item of items) {
      for (const { id } of item.diagnostics) {
        const list = byDiagnostic.get(id);
        if (list) list.push(item);
        else byDiagnostic.set(id, [item]);
      }
    }
    (this.mapping.except ?? []).forEach((exception, position) => {
      if (exception.action === 'original') return;
      if (exception.diagnostic !== undefined) {
        const diagnostic = diagnostics.get(exception.diagnostic);
        if (diagnostic && isAccessDiagnostic(diagnostic)) return invalid(position, 'access-only');
      }
      const named = exception.ref !== undefined ? (byRef.get(exception.ref) ?? []) : (byDiagnostic.get(exception.diagnostic as string) ?? []);
      if (exception.action === 'stop') {
        const distinct = new Set(named.flatMap((item) => item.diagnostics.map((diagnostic) => diagnostic.id)));
        if (exception.ref !== undefined && distinct.size > 1) invalid(position, 'ambiguous');
        return;
      }
      const fitting = named.filter((item) => fits(exception.action, item.kind));
      if (new Set(fitting.map((item) => item.kind)).size > 1 || (exception.ref !== undefined && fitting.length > 1)) invalid(position, 'ambiguous');
    });
    for (const item of items) {
      const matches = this.matching(item);
      for (const [, position] of matches.slice(1)) invalid(position, 'duplicate');
    }
    return issues;
  }
}

// ---------------------------------------------------------------------------------------------
// Decision rows
// ---------------------------------------------------------------------------------------------

export function decisionRow(bundleDigest: Digest, row: Omit<PlanDecision, 'id' | 'scopeDigest'> & { id?: string }, evidence: JsonValue): PlanDecision {
  const { subject, ref, action } = row;
  const id = row.id ?? `${subject}:${ref}:${action}`;
  return { ...row, id, scopeDigest: computePlanDecisionScopeDigest(bundleDigest, subject, ref, action, evidence) };
}

export function linkRow(bundle: SourceBundle, ref: BundleRef<'link'>, action: 'inert-link' | 'drop-fragment'): PlanDecision {
  const record = bundle.links.get(ref) as LinkRecord;
  const diagnostic = record.classification.type === 'unresolved' ? bundle.diagnostics.get(record.classification.diagnostic) : undefined;
  return decisionRow(bundle.bundleDigest, { subject: 'link', ref, action, ...(diagnostic && { id: diagnostic.id }) }, [
    digestLinkDestination(record),
    record.location as unknown as JsonValue,
    diagnostic ? diagnosticEvidence(diagnostic) : null,
  ]);
}

export function revisionRow(
  bundle: SourceBundle,
  subject: 'empty-body' | 'original-body' | 'source-address',
  ref: BundleRef<'revision'>,
  action: string,
): PlanDecision {
  return decisionRow(bundle.bundleDigest, { subject, ref, action }, [(bundle.revisions.get(ref) as SourceRevision).sourceBodyDigest]);
}

export function authorRow(bundle: SourceBundle, subject: 'author' | 'helper-author', ref: PlanRef, author: MissingAuthor): PlanDecision {
  if (author === 'missing-person') return decisionRow(bundle.bundleDigest, { subject, ref, action: 'missing-person' }, [null]);
  return decisionRow(bundle.bundleDigest, { subject, ref, action: 'map-person', person: author }, [author]);
}

export function extractionRows(bundle: SourceBundle): PlanDecision[] {
  return bundle.manifest.extraction.decisions.flatMap(({ diagnostic: id, action }) => {
    const diagnostic = bundle.diagnostics.get(id);
    if (!diagnostic) return [];
    const ref = (diagnostic.sourceRef ?? null) as PlanRef | null;
    return [decisionRow(bundle.bundleDigest, { id, subject: 'extraction', ref, action }, [diagnosticEvidence(diagnostic), action])];
  });
}

/** The rows an approved item becomes. */
export function itemRows(bundle: SourceBundle, item: Item, value: string): PlanDecision[] {
  const { kind, ref, diagnostics } = item;
  switch (kind) {
    case 'unresolvedLinks':
      return [linkRow(bundle, ref as BundleRef<'link'>, 'inert-link')];
    case 'lostFragments':
      return [linkRow(bundle, ref as BundleRef<'link'>, 'drop-fragment')];
    case 'emptyBodies':
      return [revisionRow(bundle, 'empty-body', ref as BundleRef<'revision'>, 'accept-empty-body')];
    case 'sourceAddresses':
      return [revisionRow(bundle, 'source-address', ref as BundleRef<'revision'>, value)];
    case 'missingAuthors':
      return [authorRow(bundle, 'author', ref, value as MissingAuthor)];
    case 'missingParents': {
      const action = value === 'preserve-path' ? 'accept-preserve-path' : 'accept-missing-parent';
      // A page whose only missing-record diagnostic also reports a loss has a row of its own beside the loss row.
      if (diagnostics.length === 0) return [decisionRow(bundle.bundleDigest, { subject: 'diagnostic', ref, action }, null)];
      return diagnostics.map((diagnostic) =>
        decisionRow(bundle.bundleDigest, { id: diagnostic.id, subject: 'diagnostic', ref, action }, diagnosticEvidence(diagnostic)),
      );
    }
    default: {
      const [diagnostic] = diagnostics;
      const action = kind === 'conversionLosses' && diagnostic.conversion?.kind === 'static' ? 'accept-static' : 'accept-loss';
      const source = (diagnostic.sourceRef ?? null) as PlanRef | null;
      return [decisionRow(bundle.bundleDigest, { id: diagnostic.id, subject: 'diagnostic', ref: source, action }, diagnosticEvidence(diagnostic))];
    }
  }
}

const ITEM_CODES: Record<ItemKind, PlanCode> = {
  unresolvedLinks: 'link-decision-missing',
  lostFragments: 'link-decision-missing',
  emptyBodies: 'empty-body-decision',
  missingParents: 'decision-missing',
  missingAuthors: 'author-missing',
  conversionLosses: 'decision-missing',
  omittedData: 'decision-missing',
  sourceAddresses: 'source-address-visible',
};

function pendingIssue(item: Item, stopped: boolean, issue: Issue): PlanIssue {
  const [diagnostic] = item.diagnostics;
  const ref = diagnostic && item.ref === diagnostic.id ? [] : [item.ref];
  return issue(ITEM_CODES[item.kind], {
    refs: ref,
    decisionKind: item.kind,
    ...(diagnostic && { diagnosticId: diagnostic.id }),
    ...(stopped && { reason: 'stopped' }),
  });
}

export type Expansion = Readonly<{
  decisions: PlanDecision[];
  issues: PlanIssue[];
  pending: Item[];
}>;

/** Resolves a batch of items against the mapping file. */
export function expandPlanDecisions(bundle: SourceBundle, selectors: Selectors, items: readonly Item[], issue: Issue): Expansion {
  const decisions: PlanDecision[] = [];
  const issues: PlanIssue[] = [];
  const pending: Item[] = [];
  for (const item of items) {
    const resolution = selectors.resolve(item);
    if (resolution.state === 'approved') {
      decisions.push(...itemRows(bundle, item, resolution.value));
    } else {
      pending.push(item);
      issues.push(pendingIssue(item, resolution.state === 'stopped', issue));
    }
  }
  return { decisions, issues, pending };
}

/** A bundle with nothing to import but its diagnostics. */
export const isZeroWork = (manifest: BundleManifest): boolean => STREAM_KINDS.every((kind, i) => kind === 'diagnostic' || manifest.streams[i].count === 0);

/** The revisions a history choice imports: every one of a page chosen whole, otherwise the current one. */
export function selectedRevisions(bundle: SourceBundle, historySelections: readonly HistorySelection[], helper: boolean): Set<PlanRef> {
  const choices = new Map(historySelections.map((selection) => [selection.page, selection.choice]));
  const selected = new Set<PlanRef>();
  for (const revision of bundle.revisions.values()) {
    if (choices.get(revision.page) === 'all' || revision.current) selected.add(revision.ref);
  }
  if (helper) selected.add('helper/revision/root');
  return selected;
}

/** The revision of the unresolved link that names each link diagnostic. */
export const linkDiagnosticRevisions = (bundle: SourceBundle): Map<DiagnosticId, BundleRef<'revision'>> =>
  new Map(
    [...bundle.links.values()].flatMap((link) =>
      link.classification.type === 'unresolved' ? [[link.classification.diagnostic, link.revision as BundleRef<'revision'>] as const] : [],
    ),
  );

/** Canonical bytes under the plan's bounds, for comparing values. */
export const planBytes = (value: unknown): Buffer => canonicalJson(value as JsonValue, IMPORT_PLAN_LIMITS.planBytes, IMPORT_PLAN_LIMITS.planJsonNodes);

export const samePlanValue = (a: unknown, b: unknown): boolean => planBytes(a).equals(planBytes(b));
