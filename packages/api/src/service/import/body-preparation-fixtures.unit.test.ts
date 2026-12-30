/**
 * Both validator fixtures, from a sealed and validated bundle to prepared
 * revisions. The plan's targets and decisions are made here.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type BundleRef,
  type ImportDiagnostic,
  type LinkRecord,
  type PageRecord,
  type RevisionRecord,
  readRecords,
  type StreamKind,
  validateBundle,
} from '@crowi/import-contract';
import { BUNDLE_DIGEST, hex, linkDecision, revisionDecision } from 'src/test/import-body-input';
import { type BuiltFixture, buildApiStyleBundle, buildFileStyleBundle } from '../../../../import-contract/src/__fixtures__/build-bundles';
import { type BodyLinkInput, type BodyPreparationInput, matchesPreparedBody, type PlannedBodyTarget, prepareImportedRevision } from './body-preparation';
import { digestLinkDestination, type LinkPlan } from './plan-types';

const ORIGIN = 'https://wiki.example';

async function collect<K extends StreamKind>(bundle: BuiltFixture, kind: K) {
  const descriptor = bundle.manifest.streams.find((stream) => stream.kind === kind);
  const records = [];
  for await (const record of readRecords(bundle.dir, descriptor as never)) records.push(record);
  return records as unknown as K extends 'revision' ? RevisionRecord[] : K extends 'link' ? LinkRecord[] : K extends 'page' ? PageRecord[] : ImportDiagnostic[];
}

function targetOf(record: LinkRecord, revision: RevisionRecord, pagePath: (ref: string) => string): PlannedBodyTarget {
  const { classification } = record;
  if (classification.type === 'unresolved') return { kind: 'inert' };
  if (classification.type === 'external') return { kind: 'external', url: classification.url };
  const { ref } = classification;
  if (ref.startsWith('person/')) return { kind: 'person', ref: ref as BundleRef<'person'>, username: 'importer' };
  if (ref.startsWith('attachment/')) return { kind: 'attachment', ref: ref as BundleRef<'attachment'>, attachmentId: hex(7) };
  const page = ref as BundleRef<'page'>;
  return { kind: 'page', ref: page, path: pagePath(ref === revision.page ? revision.page : ref), fragment: null };
}

function inputOf(
  bundle: BuiltFixture,
  revision: RevisionRecord,
  records: LinkRecord[],
  diagnostics: ImportDiagnostic[],
  pagePath: (ref: string) => string,
): BodyPreparationInput {
  const decisions = [];
  const links: BodyLinkInput[] = records.map((record) => {
    const target = targetOf(record, revision, pagePath);
    const diagnostic = diagnostics.find((entry) => record.classification.type === 'unresolved' && entry.id === record.classification.diagnostic);
    const disposition: LinkPlan['disposition'] =
      target.kind === 'inert' ? 'inert' : target.kind === 'external' ? 'retain-external' : record.destination.fragment ? 'drop-fragment' : 'rewrite';
    if (disposition === 'inert') decisions.push(linkDecision(record, 'inert-link', diagnostic));
    if (disposition === 'drop-fragment') decisions.push(linkDecision(record, 'drop-fragment', diagnostic));
    const plan: LinkPlan = {
      ref: record.ref,
      revision: record.revision,
      location: record.location,
      classification: record.classification.type,
      targetRef: record.classification.type === 'source' ? record.classification.ref : null,
      disposition,
      diagnosticId: record.classification.type === 'unresolved' ? record.classification.diagnostic : null,
      destinationDigest: digestLinkDestination(record),
    };
    return { record, plan, target };
  });
  const empty = revision.body.trim() === '';
  if (empty) decisions.push(revisionDecision('empty-body', revision.body, revision.ref));
  return {
    source: bundle.manifest.source,
    bundleDigest: BUNDLE_DIGEST,
    revision,
    revisionPlan: {
      ref: revision.ref,
      pageRef: revision.page,
      revisionId: hex(revision.ordinal + 1),
      sourceOrdinal: revision.ordinal,
      sequence: revision.ordinal,
      parentRevisionId: null,
      stageId: hex(2),
      revisionKey: 'key',
      historyOperationId: 'operation',
      historyEntryId: hex(3),
      authorId: hex(4),
      createdAt: revision.date ?? '2026-01-02T03:04:05.000Z',
      dateKnown: revision.dateKnown,
      sourceBodyDigest: revision.bodySha256,
      sourceBodyBytes: Buffer.byteLength(revision.body, 'utf8'),
      bodyConversion: revision.body === '' ? 'empty' : empty ? 'whitespace' : 'none',
      selected: true,
    },
    pagePath: pagePath(revision.page),
    links,
    diagnostics,
    decisions,
    targetOrigins: [ORIGIN],
    backlinkOrigins: [ORIGIN],
    includeLoopback: false,
    sourceAddressText: 'keep',
  };
}

describe('validator fixtures (AC-20)', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'crowi-body-fixtures-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test.each([
    ['API style', buildApiStyleBundle],
    ['file style', buildFileStyleBundle],
  ])('prepares every revision of the %s bundle, the same every time', async (_name, build) => {
    const bundle = await build(dir);
    expect((await validateBundle({ kind: 'sealed', dir: bundle.dir } as never)).status).toBe('valid');
    const revisions = await collect(bundle, 'revision');
    const links = await collect(bundle, 'link');
    const diagnostics = await collect(bundle, 'diagnostic');
    const pages = await collect(bundle, 'page');
    const pagePath = (ref: string): string => `/imports/page-${pages.findIndex((page) => page.ref === ref)}`;

    expect(revisions.length).toBeGreaterThan(0);
    for (const revision of revisions) {
      const input = inputOf(
        bundle,
        revision,
        links.filter((link) => link.revision === revision.ref),
        diagnostics.filter((entry) => entry.sourceRef === revision.ref),
        pagePath,
      );
      const first = await prepareImportedRevision(input);
      if (first.kind !== 'prepared') throw new Error(`blocked: ${JSON.stringify(first.issue)} for ${JSON.stringify(revision.body)}`);
      const again = await prepareImportedRevision(input);
      expect(again.kind === 'prepared' && matchesPreparedBody(again.revision, first.revision.contribution, first.revision.links)).toBe(true);
    }
  });
});
