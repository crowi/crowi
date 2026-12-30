// A test-only source that behaves like a paged HTTP API. Everything in it is
// invented and nothing is fetched.

import { sha256Hex } from '../../canonical-json';
import type { ImportCapability, ImportCheckpointClaims, ImportSink } from '../../importer';
import type { ImportCapabilities, ImportDiagnostic, RevisionRecord } from '../../schemas';
import { type BundleRef, encodeBundleRef } from '../../source-ref';
import { chunks } from '../../test-fixtures';
import { derivedRef, linksOf, note, policy } from './shared';

export const API_STYLE_ADAPTER = { name: 'fixture-api', version: '1' };

/** The diagnostic whose loss the test accepts when it prepares the import. */
export const API_STYLE_ACCEPTED_LOSS = 'conversion:attachment-a2-filename';

/** Sentinels that must never reach a bundle or a report. */
export const API_STYLE_SECRETS = {
  signature: 'sig-SENTINEL-7f3a9c',
  email: 'alice.sentinel@example.invalid',
  filename: 'sentinel-diagram.png',
  message: 'sentinel-message-text',
  sourceLocation: 'sentinel-location/page/1',
  policy: 'sentinel-conversion-policy',
  body: 'sentinel-body-words',
};

const signed = (id: string) => `https://files.example.invalid/${id}?signature=${API_STYLE_SECRETS.signature}`;
const stable = (id: string) => `https://files.example.invalid/${id}`;

interface SourcePage {
  id: string;
  parent: string | null;
  revisions: { id: string; date: string | null; body: string }[];
}

export const API_STYLE_DATASET = {
  people: ['alice', 'bob'],
  attachments: [
    { id: 'a1', page: 'p1', author: null as string | null, filename: API_STYLE_SECRETS.filename, url: signed('a1'), bytes: 'diagram bytes' },
    { id: 'a2', page: 'p3', author: 'bob' as string | null, filename: 'report_1.bin', url: signed('a2'), bytes: 'report bytes' },
  ],
  pages: [
    {
      id: 'p1',
      parent: null,
      revisions: [
        // Later ordinals carry earlier dates, and one date is unknown.
        { id: 'p1-0', date: '2025-03-01T00:00:00.000Z', body: 'first draft' },
        { id: 'p1-1', date: null, body: 'second draft' },
        {
          id: 'p1-2',
          date: '2024-01-01T00:00:00.000Z',
          body: `${API_STYLE_SECRETS.body} [[/Three]] ![diagram](${signed('a1')}) [site](https://example.invalid/) [gone](/nowhere)`,
        },
      ],
    },
    // The parent of p2 is listed after it.
    { id: 'p2', parent: 'p3', revisions: [{ id: 'p2-0', date: '2025-01-01T00:00:00.000Z', body: 'converted [one](/One)' }] },
    { id: 'p3', parent: null, revisions: [{ id: 'p3-0', date: '2025-01-02T00:00:00.000Z', body: 'three' }] },
  ] as SourcePage[],
};

const CAPABILITIES: ImportCapabilities = {
  pages: { permissions: 'partial', history: 'available' },
  attachments: { permissions: 'partial' },
  consistency: { snapshot: 'cursor-consistent', basis: ['the cursor pins the listing'] },
  checkpoint: 'resumable',
};

const PAGE_SIZE = 2;
const SNAPSHOT_GAP = 'gap:snapshot';

const pageRef = (id: string) => encodeBundleRef('page', id);
const personRef = (id: string) => encodeBundleRef('person', id);

const permissionLoss = (subject: BundleRef<'page' | 'attachment'>): ImportDiagnostic =>
  note(`permission:${subject}`, {
    subject: 'permission',
    scope: 'entity',
    information: 'missing',
    disposition: 'requires-decision',
    sourceRef: subject,
  });

const partialPolicy = (subject: BundleRef<'page' | 'attachment'>) =>
  policy(subject, {
    coverage: 'partial',
    mode: 'explicit',
    bindings: [{ principal: 'person', ref: personRef('alice'), level: 'edit' }],
    evidence: ['the API lists direct grants only'],
    losses: [`permission:${subject}`],
    expectedAccess: null,
  });

const resolve = (address: string) => {
  const pages: Record<string, string> = { '/One': 'p1', '/Three': 'p3' };
  if (pages[address]) return { type: 'source' as const, candidates: [pageRef(pages[address])] };
  if (address === stable('a1')) return { type: 'source' as const, candidates: [encodeBundleRef('attachment', 'a1')] };
  if (address.startsWith('https://example.invalid/')) return { type: 'external' as const };
  return { type: 'source' as const, candidates: [] };
};

async function sendPage(sink: ImportSink, page: SourcePage): Promise<void> {
  const ref = pageRef(page.id);
  const current = page.revisions[page.revisions.length - 1];
  await sink.record({
    kind: 'page',
    ref,
    parent: page.parent === null ? null : pageRef(page.parent),
    parentMissing: false,
    title: page.id === 'p1' ? 'One' : page.id === 'p3' ? 'Three' : 'Two',
    pathCandidate: [page.id],
    pageKind: 'ordinary',
    creator: personRef('alice'),
    currentRevision: encodeBundleRef('revision', current.id),
    historyAccess: 'unknown',
    historyAccessEvidence: ['the API does not report past access'],
    historyOrder: { kind: 'source-evidence', evidence: ['revision numbers'] },
  });
  sink.diagnostic(
    note(`history-access:${ref}`, {
      subject: 'history-access',
      scope: 'entity',
      information: 'missing',
      disposition: 'requires-decision',
      sourceRef: ref,
    }),
  );

  for (const [ordinal, source] of page.revisions.entries()) {
    const isCurrent = source.id === current.id;
    // The signed address is replaced before anything is recorded.
    const body = source.body.replaceAll(/\?signature=[^)\s]+/g, '');
    const revision: RevisionRecord = {
      kind: 'revision',
      ref: encodeBundleRef('revision', source.id),
      page: ref,
      author: personRef('alice'),
      ordinal,
      date: source.date,
      dateKnown: source.date !== null,
      current: isCurrent,
      body,
      bodySha256: sha256Hex(Buffer.from(body, 'utf8')),
      historicalAccess: isCurrent ? null : { coverage: 'partial', expectedAccess: null, evidence: [] },
    };
    await sink.record(revision);
    for (const { link, diagnostic } of linksOf(revision, resolve)) {
      await sink.record(link);
      if (diagnostic) sink.diagnostic(diagnostic);
    }
    if (body.startsWith('converted')) {
      sink.diagnostic(
        note('conversion:macro', {
          subject: 'body-conversion',
          scope: 'entity',
          information: 'transformed',
          disposition: 'requires-decision',
          sourceRef: revision.ref as BundleRef<'revision'>,
          message: API_STYLE_SECRETS.message,
          sourceLocation: API_STYLE_SECRETS.sourceLocation,
          conversion: { kind: 'static', policy: API_STYLE_SECRETS.policy },
        }),
      );
    }
  }
  await sink.record(partialPolicy(ref));
  sink.diagnostic(permissionLoss(ref));
}

async function sendAttachments(sink: ImportSink, pageIds: string[]): Promise<void> {
  for (const source of API_STYLE_DATASET.attachments.filter((attachment) => pageIds.includes(attachment.page))) {
    const blob = await sink.blob(chunks(source.bytes));
    const ref = encodeBundleRef('attachment', source.id);
    const evidence = ['the API lists direct grants only'];
    await sink.record({
      kind: 'attachment',
      ref,
      page: pageRef(source.page),
      author: source.author === null ? null : personRef(source.author),
      filename: source.filename,
      declaredMime: null,
      size: blob.size,
      sha256: blob.sha256,
      accessCoverage: 'partial',
      accessEvidence: evidence,
    });
    await sink.record(partialPolicy(ref));
    sink.diagnostic(permissionLoss(ref));
    if (source.author === null) {
      sink.diagnostic(note(`author:${ref}`, { subject: 'other', scope: 'entity', information: 'missing', disposition: 'requires-decision', sourceRef: ref }));
    }
    if (source.id === 'a2') {
      sink.diagnostic(
        note(API_STYLE_ACCEPTED_LOSS, {
          subject: 'other',
          scope: 'entity',
          information: 'transformed',
          disposition: 'blocking',
          decisionScope: 'extraction-loss',
          sourceRef: ref,
          conversion: { kind: 'static', policy: 'replace characters the target cannot store' },
        }),
      );
    }
  }
}

async function sendPeople(sink: ImportSink): Promise<void> {
  for (const id of API_STYLE_DATASET.people) {
    await sink.record({
      kind: 'person',
      ref: personRef(id),
      displayName: id,
      email: id === 'alice' ? API_STYLE_SECRETS.email : `${id}@example.invalid`,
      username: id,
      missingAttributes: [],
    });
  }
  const role = encodeBundleRef('role', 'editors');
  await sink.record({ kind: 'role', ref: role, name: 'editors', sourceName: 'Editors', ownership: 'source-static', synthetic: false });
  const person = personRef('alice');
  await sink.record({ kind: 'roleMembership', ref: derivedRef('roleMembership', [role, person]), role, person });
}

export function createApiStyleImporter(): ImportCapability {
  return {
    sourceKind: 'fixture-api',
    adapter: API_STYLE_ADAPTER,
    contractVersions: ['1.0'],
    inputs: ['api'],
    check: async () => ({ source: { instance: 'api.example.invalid', dataset: 'space-1' }, capabilities: CAPABILITIES, diagnostics: [] }),
    async read(_request, sink) {
      sink.diagnostic(note(SNAPSHOT_GAP, { subject: 'other', scope: 'selection', information: 'missing', disposition: 'requires-decision' }));
      await sendPeople(sink);
      const claims: ImportCheckpointClaims = { capabilities: CAPABILITIES, gaps: [SNAPSHOT_GAP], zeroWork: false };
      for (let start = 0; start < API_STYLE_DATASET.pages.length; start += PAGE_SIZE) {
        const batch = API_STYLE_DATASET.pages.slice(start, start + PAGE_SIZE);
        for (const page of batch) await sendPage(sink, page);
        await sendAttachments(
          sink,
          batch.map((page) => page.id),
        );
        await sink.checkpoint({ identity: { space: 'space-1' }, cursor: start + PAGE_SIZE, completedScope: batch.map((page) => page.id), claims });
      }
      return { capabilities: CAPABILITIES, gaps: [SNAPSHOT_GAP], zeroWork: false };
    },
  };
}
