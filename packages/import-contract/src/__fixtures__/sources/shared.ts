// Record builders shared by the two test-only sources.
import { enumerateBodyDestinations } from '../../body-destinations';
import { canonicalJson, sha256Hex } from '../../canonical-json';
import { classifyBodyDestination, type LinkEvidence } from '../../link-classification';
import type { ImportDiagnostic, LinkRecord, PolicyRecord, RevisionRecord } from '../../schemas';
import { type BundleRef, encodeBundleRef } from '../../source-ref';

export const derivedRef = <K extends 'policy' | 'roleMembership'>(kind: K, naturalKey: string[]): BundleRef<K> =>
  encodeBundleRef(kind, `derived:${sha256Hex(canonicalJson(naturalKey, 10_000))}`);

export function policy(subject: BundleRef<'page' | 'attachment'>, rest: Omit<PolicyRecord, 'kind' | 'ref' | 'subject'>): PolicyRecord {
  return { kind: 'policy', ref: derivedRef('policy', [subject]), subject, ...rest };
}

export const note = (
  id: string,
  overrides: Partial<ImportDiagnostic> & Pick<ImportDiagnostic, 'subject' | 'scope' | 'information' | 'disposition'>,
): ImportDiagnostic => {
  const severity = overrides.disposition === 'requires-decision' ? 'warning' : overrides.disposition === 'blocking' ? 'blocking' : 'info';
  return {
    kind: 'diagnostic',
    id,
    code: 'import.fixture.note',
    severity,
    message: 'fixture note',
    decisionScope: overrides.disposition === 'requires-decision' ? 'target-plan' : 'none',
    ...overrides,
  };
};

/** Every destination of the body as a link record, classified by the source's answer for its address. */
export function linksOf(revision: RevisionRecord, answer: (address: string) => LinkEvidence): { link: LinkRecord; diagnostic?: ImportDiagnostic }[] {
  return enumerateBodyDestinations(revision.body).map((destination) => classifyBodyDestination(revision, destination, answer(destination.address)));
}
