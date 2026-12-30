/**
 * Builds the input of `prepareImportedRevision` for a body: records come from
 * the real listing and classification, so offsets and digests are never typed
 * by hand. Tests name the targets by the address the body writes.
 */
import {
  type BundleRef,
  classifyBodyDestination,
  encodeBundleRef,
  enumerateBodyDestinations,
  type ImportDiagnostic,
  type LinkEvidence,
  type LinkRecord,
  type RevisionRecord,
  sha256Hex,
} from '@crowi/import-contract';
import type { BodyLinkInput, BodyPreparationInput, PlannedBodyTarget, PreparedImportedRevision } from 'src/service/import/body-preparation';
import { prepareImportedRevision } from 'src/service/import/body-preparation';
import {
  computePlanDecisionScopeDigest,
  digestLinkDestination,
  type LinkPlan,
  type PlanDecision,
  type PlanDecisionSubject,
  type PlanRef,
  type SelectedRevisionPlan,
} from 'src/service/import/plan-types';

export const hex = (n: number): string => n.toString(16).padStart(24, '0');
export const digest = (text: string): string => sha256Hex(Buffer.from(text, 'utf8'));
export const BUNDLE_DIGEST = digest('bundle');
export const DATE = '2026-01-02T03:04:05.000Z';
export const PAGE_REF = encodeBundleRef('page', 'p1');
export const REVISION_REF = encodeBundleRef('revision', 'r1');
export const ATTACHMENT_ID = '0123456789abcdef01234567';
export const PAGE_PATH = '/imports/here';

export type TargetSpec =
  | { page: string; anchor?: string; revision?: BundleRef<'revision'>; id?: string }
  | { person: string }
  | { attachment: string; name?: string }
  | 'external'
  | 'inert';

export interface InputOptions {
  targets?: Record<string, TargetSpec>;
  /** Leave out the approval of every `inert` or `drop-fragment`. */
  approve?: boolean;
  decisions?: readonly PlanDecision[];
  plan?: Partial<SelectedRevisionPlan>;
  input?: Partial<BodyPreparationInput>;
  revision?: Partial<RevisionRecord>;
}

const scope = (subject: PlanDecisionSubject, ref: PlanRef, action: string, evidence: Parameters<typeof computePlanDecisionScopeDigest>[4]) =>
  computePlanDecisionScopeDigest(BUNDLE_DIGEST, subject, ref, action, evidence);

export function revisionDecision(subject: 'empty-body' | 'original-body', body: string, ref: PlanRef = REVISION_REF): PlanDecision {
  const action = subject === 'empty-body' ? 'accept-empty-body' : 'keep-original';
  return { id: `${subject}:${ref}:${action}`, subject, ref, action, scopeDigest: scope(subject, ref, action, [digest(body)]) };
}

export function linkDecision(record: LinkRecord, action: 'inert-link' | 'drop-fragment', diagnostic: ImportDiagnostic | undefined): PlanDecision {
  const evidence = diagnostic
    ? [
        diagnostic.id,
        diagnostic.scope,
        diagnostic.sourceRef ?? null,
        diagnostic.location ?? null,
        diagnostic.sourceLocation === undefined ? null : digest(diagnostic.sourceLocation),
        diagnostic.conversion ? digest(diagnostic.conversion.policy) : null,
      ]
    : null;
  return {
    id: diagnostic ? diagnostic.id : `link:${record.ref}:${action}`,
    subject: 'link',
    ref: record.ref,
    action,
    scopeDigest: scope('link', record.ref, action, [digestLinkDestination(record), record.location, evidence]),
  };
}

/** The wiki the bundle was extracted from, and the wiki it is imported into. */
export const SOURCE_ORIGIN = 'https://old.example';
export const TARGET_ORIGIN = 'https://wiki.example';

export function buildInput(body: string, options: InputOptions = {}): BodyPreparationInput {
  const targets = options.targets ?? {};
  const revision: RevisionRecord = {
    kind: 'revision',
    ref: REVISION_REF,
    page: PAGE_REF,
    author: encodeBundleRef('person', 'alice'),
    ordinal: 0,
    date: DATE,
    dateKnown: true,
    current: true,
    body,
    bodySha256: digest(body),
    historicalAccess: null,
    ...options.revision,
  };
  const diagnostics: ImportDiagnostic[] = [];
  const decisions: PlanDecision[] = [];

  const links: BodyLinkInput[] = enumerateBodyDestinations(body).map((destination) => {
    const address = destination.address;
    const image = destination.kind === 'image' || destination.kind === 'html-image' || (destination.definitionUses?.includes('image') ?? false);
    const spec: TargetSpec =
      targets[address] ??
      (destination.kind === 'mention'
        ? { person: address }
        : address.startsWith('#') && !image
          ? { page: PAGE_PATH, anchor: decodeURIComponent(address.slice(1)), id: 'p1' }
          : /^https?:/.test(address) && !address.startsWith(SOURCE_ORIGIN)
            ? 'external'
            : 'inert');

    let evidence: LinkEvidence = { type: 'unresolved', reason: 'unsupported' };
    let target: PlannedBodyTarget = { kind: 'inert' };
    let targetRef: BundleRef | null = null;
    if (spec === 'external') {
      evidence = { type: 'external' };
      target = { kind: 'external', url: address };
    } else if (spec !== 'inert') {
      if ('page' in spec) {
        const ref = encodeBundleRef('page', spec.id ?? (spec.page.slice(1).replace(/[^a-z0-9]/gi, '-') || 'root'));
        const fragment = spec.anchor === undefined ? null : { anchorId: spec.anchor, targetRevision: spec.revision ?? (REVISION_REF as BundleRef<'revision'>) };
        target = { kind: 'page', ref, path: spec.page, fragment };
        targetRef = ref;
      } else if ('person' in spec) {
        const ref = encodeBundleRef('person', address);
        target = { kind: 'person', ref, username: spec.person };
        targetRef = ref;
      } else {
        const ref = encodeBundleRef('attachment', spec.name ?? 'a1');
        target = { kind: 'attachment', ref, attachmentId: spec.attachment };
        targetRef = ref;
      }
      evidence = { type: 'source', candidates: [targetRef as BundleRef<'page' | 'attachment' | 'person'>] };
    }

    const classified = classifyBodyDestination(revision, destination, evidence);
    const record = classified.link;
    if (classified.diagnostic) diagnostics.push(classified.diagnostic);
    if (record.classification.type === 'source') targetRef = record.classification.ref;
    if (record.classification.type === 'unresolved') {
      target = { kind: 'inert' };
      targetRef = null;
    }

    let disposition: LinkPlan['disposition'];
    if (target.kind === 'inert') disposition = 'inert';
    else if (target.kind === 'external') disposition = 'retain-external';
    else disposition = record.destination.fragment && !(target.kind === 'page' && target.fragment) ? 'drop-fragment' : 'rewrite';
    if (options.approve !== false && disposition === 'inert') decisions.push(linkDecision(record, 'inert-link', classified.diagnostic));
    if (options.approve !== false && disposition === 'drop-fragment') decisions.push(linkDecision(record, 'drop-fragment', classified.diagnostic));

    const plan: LinkPlan = {
      ref: record.ref,
      revision: record.revision,
      location: record.location,
      classification: record.classification.type,
      targetRef: target.kind === 'external' ? null : targetRef,
      disposition,
      diagnosticId: classified.diagnostic?.id ?? null,
      destinationDigest: digestLinkDestination(record),
    };
    return { record, plan, target };
  });

  const blank = body.trim() === '';
  const revisionPlan: SelectedRevisionPlan = {
    ref: REVISION_REF,
    pageRef: PAGE_REF,
    revisionId: hex(100),
    sourceOrdinal: 0,
    sequence: 3,
    parentRevisionId: hex(99),
    stageId: hex(101),
    revisionKey: 'key',
    historyOperationId: 'operation',
    historyEntryId: hex(102),
    authorId: hex(103),
    createdAt: DATE,
    dateKnown: true,
    sourceBodyDigest: digest(body),
    sourceBodyBytes: Buffer.byteLength(body, 'utf8'),
    bodyConversion: body === '' ? 'empty' : blank ? 'whitespace' : 'none',
    selected: true,
    ...options.plan,
  };

  return {
    source: { kind: 'wiki', instance: 'old.example', dataset: 'main', adapter: { name: 'test', version: '1' }, contractVersion: '1.0' },
    bundleDigest: BUNDLE_DIGEST,
    revision,
    revisionPlan,
    pagePath: PAGE_PATH,
    links,
    diagnostics,
    decisions: [...decisions, ...(options.decisions ?? [])],
    targetOrigins: [TARGET_ORIGIN],
    backlinkOrigins: [TARGET_ORIGIN],
    includeLoopback: false,
    sourceAddressText: 'stop',
    ...options.input,
  } as BodyPreparationInput;
}

export async function prepared(body: string, options: InputOptions = {}): Promise<PreparedImportedRevision> {
  const result = await prepareImportedRevision(buildInput(body, options));
  if (result.kind === 'blocked') throw new Error(`blocked: ${JSON.stringify(result.issue)} for ${JSON.stringify(body)}`);
  return result.revision;
}

export async function blockedCode(body: string, options: InputOptions = {}): Promise<string> {
  const result = await prepareImportedRevision(buildInput(body, options));
  return result.kind === 'blocked' ? result.issue.code : `prepared: ${JSON.stringify(result.revision.body)}`;
}
