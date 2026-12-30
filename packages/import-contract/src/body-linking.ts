/** The procedure adapters share: list the destinations of a body, classify each, and check the records. */
import { type BodyDestination, enumerateBodyDestinations } from './body-destinations';
import { canonicalJson, sha256Hex } from './canonical-json';
import { ImportBundleError } from './errors';
import { IMPORT_LIMITS } from './limits';
import { classifyBodyDestination, type LinkEvidence, validateBodyDestinations } from './link-classification';
import type { WrittenLink } from './markdown-writing';
import type { ImportDiagnostic, LinkRecord, RevisionRecord } from './schemas';

export interface LinkedBody {
  references: readonly { start: number; end: number; address: string; evidence: LinkEvidence }[];
  links: readonly LinkRecord[];
  diagnostics: readonly ImportDiagnostic[];
}

/**
 * `written` is what the adapter wrote into the body, in order; the parser must read exactly those destinations.
 * `null` skips that check.
 */
export function linkBodyDestinations(
  revision: RevisionRecord,
  written: readonly WrittenLink[] | null,
  evidenceFor: (destination: BodyDestination) => LinkEvidence,
): LinkedBody {
  const destinations = enumerateBodyDestinations(revision.body);
  if (written !== null) {
    const first = destinations.findIndex((destination, i) => written[i]?.address !== destination.address);
    if (first >= 0 || written.length !== destinations.length) {
      throw new ImportBundleError('import.link.destination_mismatch', { offset: destinations[first]?.location.start ?? revision.body.length });
    }
  }
  const references: LinkedBody['references'][number][] = [];
  const links: LinkRecord[] = [];
  const diagnostics: ImportDiagnostic[] = [];
  for (const destination of destinations) {
    const evidence = evidenceFor(destination);
    const { link, diagnostic } = classifyBodyDestination(revision, destination, evidence);
    const { start, end } = destination.location;
    references.push({ start, end, address: destination.address, evidence });
    links.push(link);
    if (diagnostic) diagnostics.push(diagnostic);
  }
  validateBodyDestinations(revision, links);
  return { references, links, diagnostics };
}

export interface SourceDiagnosticInput {
  suffix: string;
  subject: ImportDiagnostic['subject'];
  sourceRef: ImportDiagnostic['sourceRef'] | null;
  sourceLocation: string | null;
  detailKey: string | null;
  message: string;
  information: 'missing' | 'transformed';
  conversion: NonNullable<ImportDiagnostic['conversion']>;
}

/** A diagnostic of one source, `import.<namespace>.<suffix>`; equal subjects, places and details give one id. */
export function sourceDiagnostic(namespace: string, input: SourceDiagnosticInput): ImportDiagnostic {
  const { suffix, sourceRef, sourceLocation, detailKey } = input;
  const digest = sha256Hex(canonicalJson([sourceRef ?? null, sourceLocation, detailKey], IMPORT_LIMITS.lineBytes - 1));
  return {
    kind: 'diagnostic',
    id: `${namespace}:${suffix}:${digest}`,
    code: `import.${namespace}.${suffix}`,
    severity: 'warning',
    message: input.message,
    information: input.information,
    subject: input.subject,
    scope: sourceRef ? 'entity' : 'selection',
    ...(sourceRef ? { sourceRef } : {}),
    ...(sourceLocation !== null ? { sourceLocation } : {}),
    conversion: { ...input.conversion },
    disposition: 'requires-decision',
    decisionScope: 'target-plan',
  };
}
