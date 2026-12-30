/**
 * How each destination of a revision body is classified, and the check that a
 * revision's link records list its destinations exactly.
 */
import { wikiLinkTargetToHref } from '@crowi/api-contract';

import { type BodyDestination, enumerateBodyDestinations } from './body-destinations';
import { canonicalJson, sha256Hex } from './canonical-json';
import { ImportBundleError, type ImportBundleErrorCode } from './errors';
import { IMPORT_LIMITS } from './limits';
import type { ImportDiagnostic, LinkClassification, LinkRecord, RevisionRecord } from './schemas';
import { type BundleRef, encodeBundleRef } from './source-ref';

export type LinkSourceRef = BundleRef<'page' | 'attachment' | 'person'>;

/** What the adapter knows about one destination. */
export type LinkEvidence =
  | { type: 'source'; candidates: readonly LinkSourceRef[] }
  | { type: 'external' }
  | { type: 'unresolved'; reason: 'unsupported' | 'unreadable' };

type UnresolvedReason = 'not_found' | 'ambiguous' | 'unsupported' | 'unreadable';

const MESSAGES: Record<UnresolvedReason, string> = {
  not_found: 'No source object matches the link target.',
  ambiguous: 'More than one source object matches the link target.',
  unsupported: 'The link target cannot be kept as written.',
  unreadable: 'The link target could not be read.',
};

/** The diagnostic codes of the unresolved links, from the reasons above. */
export const UNRESOLVED_LINK_CODES: readonly string[] = Object.keys(MESSAGES).map((reason) => `import.link.unresolved_${reason}`);

type Destination = Pick<BodyDestination, 'kind' | 'address' | 'definitionUses'>;

/** An absolute address: a scheme, and for http(s) `//` with a host (`https:page` is relative in a browser). */
export function isAbsoluteExternalUrl(address: string): boolean {
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(address)?.[1].toLowerCase();
  if (scheme === undefined) return false;
  if (scheme === 'http' || scheme === 'https') return /^https?:\/\/[^/?#]/i.test(address);
  return true;
}

const usedAsImage = (destination: Destination): boolean =>
  destination.kind === 'image' || destination.kind === 'html-image' || (destination.definitionUses?.includes('image') ?? false);

/** `#anchor` of a link into the page itself. */
const isSamePageAnchor = (destination: Destination): boolean =>
  destination.address.startsWith('#') &&
  (destination.kind === 'link' || destination.kind === 'html-link' || destination.kind === 'definition') &&
  !usedAsImage(destination);

/** Destinations that can only be unresolved, whatever the evidence says. */
const isUnsupported = (destination: Destination): boolean =>
  (destination.kind === 'wikilink' && wikiLinkTargetToHref(destination.address) === null) ||
  (destination.kind === 'definition' && usedAsImage(destination) && destination.address.startsWith('#'));

const isAllowedSource = (destination: Destination, ref: string): boolean => {
  if (destination.kind === 'mention') return ref.startsWith('person/');
  if (usedAsImage(destination)) return ref.startsWith('attachment/');
  return true;
};

const canBeExternal = (destination: Destination): boolean =>
  destination.kind !== 'wikilink' && destination.kind !== 'raw-space-link' && destination.kind !== 'mention' && isAbsoluteExternalUrl(destination.address);

/** The one definition of which classification fits which destination, for classifying and for validating. */
export function findClassificationViolation(revision: Pick<RevisionRecord, 'page'>, destination: Destination, classification: LinkClassification): boolean {
  if (isSamePageAnchor(destination)) return !(classification.type === 'source' && classification.ref === revision.page);
  if (isUnsupported(destination)) return classification.type !== 'unresolved';
  if (classification.type === 'source') return !isAllowedSource(destination, classification.ref);
  if (classification.type === 'external') return !(canBeExternal(destination) && classification.url === destination.address);
  return false;
}

function decide(
  revision: Pick<RevisionRecord, 'page'>,
  destination: Destination,
  evidence: LinkEvidence,
): { ref: LinkSourceRef } | { url: string } | { reason: UnresolvedReason } {
  if (isSamePageAnchor(destination)) return { ref: revision.page as LinkSourceRef };
  if (isUnsupported(destination)) return { reason: 'unsupported' };
  if (evidence.type === 'source') {
    const candidates = [...new Set(evidence.candidates)];
    if (candidates.length === 0) return { reason: 'not_found' };
    // A candidate of the wrong kind is a wrong answer, not one to choose among.
    if (candidates.some((ref) => !isAllowedSource(destination, ref))) return { reason: 'unsupported' };
    if (candidates.length > 1) return { reason: 'ambiguous' };
    return { ref: candidates[0] };
  }
  if (evidence.type === 'external') return canBeExternal(destination) ? { url: destination.address } : { reason: 'unsupported' };
  return { reason: evidence.reason };
}

export function classifyBodyDestination(
  revision: Pick<RevisionRecord, 'ref' | 'page'>,
  destination: BodyDestination,
  evidence: LinkEvidence,
): { link: LinkRecord; diagnostic?: ImportDiagnostic } {
  const { location } = destination;
  const digest = sha256Hex(canonicalJson([revision.ref, location.start, location.end], IMPORT_LIMITS.lineBytes - 1));
  const decision = decide(revision, destination, evidence);
  const classification: LinkClassification =
    'ref' in decision
      ? { type: 'source', ref: decision.ref }
      : 'url' in decision
        ? { type: 'external', url: decision.url }
        : { type: 'unresolved', diagnostic: `link:${digest}` };
  const link: LinkRecord = {
    kind: 'link',
    ref: encodeBundleRef('link', `derived:${digest}`),
    revision: revision.ref as LinkRecord['revision'],
    location: { ...location },
    expectedText: destination.expectedText,
    destination: { ...destination.destination },
    classification,
  };
  if (!('reason' in decision)) return { link };

  const { reason } = decision;
  const diagnostic: ImportDiagnostic = {
    kind: 'diagnostic',
    id: `link:${digest}`,
    code: `import.link.unresolved_${reason}`,
    severity: 'warning',
    message: MESSAGES[reason],
    information: 'missing',
    subject: 'link',
    scope: 'entity',
    sourceRef: revision.ref as ImportDiagnostic['sourceRef'],
    location: { ...location },
    conversion: { kind: reason === 'unsupported' || reason === 'unreadable' ? reason : 'lost', policy: 'visible-text' },
    disposition: 'requires-decision',
    decisionScope: 'target-plan',
  };
  return { link, diagnostic };
}

/**
 * Fails on the first difference between the destinations of `revision.body`
 * and `links`. Both inputs have passed the bundle schema. It parses the body
 * itself, so a record cannot claim what its destination is used for.
 */
export function validateBodyDestinations(revision: RevisionRecord, links: readonly LinkRecord[]): void {
  const fail = (code: ImportBundleErrorCode, offset: number): never => {
    throw new ImportBundleError(code, { ref: revision.ref as BundleRef, offset });
  };

  let destinations: BodyDestination[];
  try {
    destinations = enumerateBodyDestinations(revision.body);
  } catch (error) {
    if (!(error instanceof ImportBundleError)) throw error;
    throw new ImportBundleError(error.code, { ...error.context, ref: revision.ref as BundleRef });
  }

  let previousEnd = 0;
  for (const destination of destinations) {
    if (destination.location.start < previousEnd) fail('import.link.overlap', destination.location.start);
    previousEnd = Math.max(previousEnd, destination.location.end);
  }

  const byStart = new Map(destinations.map((destination) => [destination.location.start, destination]));
  const matched = new Set<BodyDestination>();
  for (const link of [...links].sort((a, b) => a.location.start - b.location.start)) {
    const { start, end } = link.location;
    const destination = byStart.get(start);
    if (link.revision !== revision.ref || !destination || matched.has(destination)) fail('import.link.extra_destination', start);
    const found = destination as BodyDestination;
    matched.add(found);
    const same =
      end === found.location.end &&
      link.expectedText === found.expectedText &&
      link.destination.raw === found.destination.raw &&
      link.destination.query === found.destination.query &&
      link.destination.fragment === found.destination.fragment;
    if (!same) fail('import.link.destination_mismatch', start);
    if (findClassificationViolation(revision, found, link.classification)) fail('import.link.invalid_classification', start);
  }
  const missing = destinations.find((destination) => !matched.has(destination));
  if (missing) fail('import.link.missing_destination', missing.location.start);
}
