/**
 * The Confluence Cloud source: it reads the selection over the API, hands records and attachments to the SDK's sink
 * and compares the source again before the bundle is sealed. It writes nothing of its own.
 */
import {
  encodeBundleRef,
  ImportBundleError,
  type ImportCapabilities,
  type ImportCapability,
  ImportCheckpointInvalidError,
  type ImportCheckRequest,
  type ImportCheckResult,
  type ImportDiagnostic,
  type ImportLimits,
  type ImportObservedPhase,
  type ImportReadRequest,
  type ImportReadResult,
  type ImportSink,
  ImportSourceFailureError,
  indexEntryCharge,
  type PageRecord,
  type PolicyRecord,
  type RevisionRecord,
  type SourceRuntime,
  sha256Hex,
} from '@crowi/import-contract';

import { version } from '../package.json';
import { RetainedBudget } from './budget';
import {
  type AttachmentMeta,
  asSourceFailure,
  basicCredential,
  ConfluenceClient,
  type ConfluenceSelection,
  isForbiddenOrMissing,
  parseSelection,
  parseSite,
} from './client';
import { convertStorage } from './conversion';
import { type DiagnosticSubject, emitDiagnostic, type Suffix } from './diagnostics';
import { downloadAttachment, downloadLocation, KnownSecrets, validateKnownSecrets } from './files';
import {
  attachmentKey,
  bundleDate,
  type ConfluenceIndex,
  derivedSourceId,
  type EntityKey,
  type IndexedEntity,
  metadataDigest,
  readPerson,
  readPrincipal,
  scanSelection,
  verifySelection,
} from './indexer';
import { CONFLUENCE_OBSERVATION, CONFLUENCE_REQUESTS } from './observation';
import { attachmentRef, createReferenceContext, linkBody, oneLine, type ReferenceContext } from './references';
import { scrubText } from './scrub';
import { collectUserIds, parseStorage } from './storage';
import type { AttachmentTarget, ConvertedBody } from './types';

const NAME = '@crowi/plugin-import-confluence';
const SOURCE_KIND = 'confluence';

const ACCESS_EVIDENCE = 'Source permissions were not requested; restricted pages may be included';
const PLANNED_BASIS = 'Current content and listings will be compared again before sealing; changes that are reverted in between cannot be seen';
const OBSERVED_BASIS = 'Current content and listings were compared again before sealing; changes that are reverted in between cannot be seen';
const CONFIRMED_ATTACHMENTS_LIMIT = 3;
const MAX_CONVERT_COUNT = 10_000;

const UNAVAILABLE_KINDS = ['blog post', 'comment', 'label', 'draft', 'archived', 'trash'] as const;

const capabilities = (basis: string): ImportCapabilities => ({
  pages: { permissions: 'absent', history: 'current-only' },
  attachments: { permissions: 'absent', evidence: [ACCESS_EVIDENCE] },
  consistency: { snapshot: 'best-effort', basis: [basis] },
  checkpoint: 'none',
});

async function credentialsOf(request: ImportCheckRequest): Promise<string> {
  const token = await request.credentials('token');
  if (token === undefined || token === '' || /[\s\x00-\x1f\x7f-\x9f]/u.test(token)) throw new ImportSourceFailureError('import.source.access_denied');
  return token;
}

interface Connection {
  selection: ConfluenceSelection;
  token: string;
  client: ConfluenceClient;
}

async function connect(request: ImportCheckRequest, runtime: SourceRuntime | undefined): Promise<Connection> {
  const selection = parseSelection(request.selection, request.limits);
  const site = parseSite(request.input.locator);
  const token = await credentialsOf(request);
  const client = new ConfluenceClient({
    site,
    email: selection.email,
    token,
    signal: request.signal,
    limits: request.limits,
    observe: request.observe,
    runtime,
  });
  return { selection, token, client };
}

// --- check ---------------------------------------------------------------------

async function checkSelection(request: ImportCheckRequest, runtime: SourceRuntime | undefined): Promise<ConfluenceSelection> {
  const { selection, client } = await connect(request, runtime);
  await readPrincipal(client);
  const budget = new RetainedBudget(request.limits.indexBudgetBytes);
  const current = async (id: string): Promise<void> => {
    const space = await client.getSpace(id);
    if (space.status !== 'current') throw new ImportSourceFailureError('import.source.invalid_selection');
  };
  let pages = false;
  for (const root of selection.roots) {
    try {
      if (root.kind === 'page') {
        const page = await client.getPage(root.id);
        await current(page.spaceId);
        pages = true;
        continue;
      }
      await current(root.id);
      if (pages) continue;
      const scope = budget.openScope();
      for await (const _page of client.listSpacePages(root.id, scope)) {
        pages = true;
        break;
      }
      scope.close();
    } catch (error) {
      asSourceFailure(error, 'import.source.unavailable');
    }
  }
  if (!pages) throw new ImportSourceFailureError('import.source.no_pages');
  return selection;
}

async function check(request: ImportCheckRequest, runtime?: SourceRuntime): Promise<ImportCheckResult> {
  try {
    const selection = await checkSelection(request, runtime);
    return { source: { instance: selection.instance, dataset: selection.dataset }, capabilities: capabilities(PLANNED_BASIS), diagnostics: [] };
  } catch (error) {
    if (!(error instanceof ImportSourceFailureError || (error instanceof ImportBundleError && error.code === 'import.bound.exceeded'))) throw error;
    const { code } = error;
    return {
      source: null,
      capabilities: {
        pages: { permissions: 'absent', history: 'unavailable' },
        attachments: { permissions: 'absent' },
        consistency: { snapshot: 'unknown', basis: [] },
        checkpoint: 'none',
      },
      diagnostics: [
        {
          kind: 'diagnostic',
          id: `confluence:${code}`,
          code,
          message: new ImportBundleError(code).message,
          severity: 'blocking',
          information: 'none',
          subject: 'other',
          scope: 'selection',
          disposition: 'blocking',
          decisionScope: 'none',
        },
      ],
    };
  }
}

// --- read ----------------------------------------------------------------------

async function emitPolicy(sink: ImportSink, subject: PolicyRecord['subject'], loss: string): Promise<void> {
  await sink.record({
    kind: 'policy',
    ref: encodeBundleRef('policy', derivedSourceId([subject])),
    subject,
    coverage: 'absent',
    mode: 'explicit',
    bindings: [],
    expectedAccess: null,
    evidence: [ACCESS_EVIDENCE],
    losses: [loss],
  });
}

interface Body {
  body: string;
  written: ConvertedBody['written'];
}

const escapeXml = (text: string): string =>
  text
    // What XML cannot hold at all.
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]/g, ' ')
    .replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Whether a failure concerns this body alone. */
const unconvertible = (error: unknown): boolean => {
  if (!(error instanceof ImportSourceFailureError || error instanceof ImportBundleError)) return false;
  const { code } = error;
  return (
    code === 'import.source.invalid_encoding' || code === 'import.source.result_limit' || code === 'import.bound.exceeded' || code.startsWith('import.link.')
  );
};

/** What the records of one run share. */
class Run {
  private readonly sink: ImportSink;
  private readonly secrets: KnownSecrets;
  private readonly budget: RetainedBudget;
  private readonly limits: ImportLimits;
  private readonly client: ConfluenceClient;
  private readonly selection: ConfluenceSelection;
  private readonly request: ImportReadRequest;

  private index!: ConfluenceIndex;
  private context!: ReferenceContext;
  private readonly attachmentsOf = new Map<string, AttachmentMeta[]>();
  private readonly unpublished = new Map<string, 'oversized' | 'unavailable'>();
  private readonly people = new Map<string, string>();
  private readonly personDigests = new Map<string, string>();
  private readonly bodyDigests = new Map<string, string>();
  private readonly emitted = new Set<string>();
  private readonly missingPersonAttributes = new Set<string>();
  private publishedAttachments = 0;
  private current: ImportObservedPhase = 'list';

  constructor(request: ImportReadRequest, sink: ImportSink, connection: Connection, budget: RetainedBudget) {
    this.request = request;
    this.limits = request.limits;
    this.client = connection.client;
    this.selection = connection.selection;
    this.budget = budget;
    this.secrets = new KnownSecrets(budget);
    const basic = basicCredential(connection.selection.email, connection.token);
    for (const value of [basic, encodeURIComponent(basic), connection.token]) this.secrets.add(value);
    this.sink = {
      // One diagnostic per id.
      record: async (record) => {
        if (record.kind === 'diagnostic') {
          if (this.emitted.has(record.id)) return;
          this.budget.chargePersistent(indexEntryCharge(record.id));
          this.emitted.add(record.id);
        }
        validateKnownSecrets(record, this.secrets);
        await sink.record(record);
      },
      blob: (input) => sink.blob(this.secrets.guard(input)),
      checkpoint: (state) => sink.checkpoint(state),
      diagnostic: (diagnostic) => sink.diagnostic(diagnostic),
    };
  }

  private phase(phase: ImportObservedPhase): void {
    this.current = phase;
    this.request.observe?.({ type: 'phase', phase });
  }

  private property(kind: string, result: 'substituted' | 'unsupported', count = 1): void {
    this.observeConversion({ category: 'property', kind, result }, count);
  }

  /** One `convert` event takes 1 to `MAX_CONVERT_COUNT`, so a larger count is split. */
  private observeConversion(
    item: { category: 'element' | 'macro' | 'property'; kind: string; result: ConvertedBody['conversions'][number]['result'] },
    count: number,
  ): void {
    for (let left = count; left > 0; left -= MAX_CONVERT_COUNT) {
      this.request.observe?.({ type: 'convert', ...item, count: Math.min(left, MAX_CONVERT_COUNT) });
    }
  }

  private diagnose(suffix: Suffix, subject: DiagnosticSubject = {}): Promise<string> {
    return emitDiagnostic(this.sink, suffix, subject);
  }

  async execute(): Promise<ImportReadResult> {
    this.phase('list');
    const principalId = await readPrincipal(this.client);
    const scope = this.budget.openScope();
    this.index = await scanSelection(this.client, this.selection, this.limits, scope, { retained: this.budget, observe: this.request.observe });
    const records = this.index.pages;
    for (const attachment of this.index.attachments.values()) {
      const list = this.attachmentsOf.get(attachment.pageId);
      if (list) list.push(attachment);
      else this.attachmentsOf.set(attachment.pageId, [attachment]);
    }
    for (const list of this.attachmentsOf.values()) list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    this.phase('attachments');
    const blocked = await this.probeAttachments(records);
    this.context = this.referenceContext();

    this.phase('content');
    for (const [key, record] of records) await this.emitPage(key, record);

    this.phase('attachments');
    // Stopped only after every body was sent, so that the conversion counts of the run are in the diagnostic file.
    if (blocked) throw new ImportSourceFailureError('import.source.read_failed');
    for (const [key, record] of records) await this.emitAttachments(key, record);

    this.phase('verify');
    await verifySelection(
      this.client,
      this.selection,
      this.index,
      { bodyDigests: this.bodyDigests, personDigests: this.personDigests, principalId },
      this.limits,
      this.budget,
    );

    const gaps = await this.emitSelectionNotes(records);
    return { capabilities: capabilities(OBSERVED_BASIS), gaps, zeroWork: false };
  }

  private pagesInOrder(records: ReadonlyMap<EntityKey, PageRecord>): IndexedEntity[] {
    return [...records.keys()].map((key) => this.index.entities.get(key) as IndexedEntity).filter((entity) => entity.kind === 'page');
  }

  /** Asks where each attachment is downloaded from, before any body is written. */
  private async probeAttachments(records: ReadonlyMap<EntityKey, PageRecord>): Promise<boolean> {
    let confirmed = 0;
    let unavailable = 0;
    for (const page of this.pagesInOrder(records)) {
      for (const attachment of this.attachmentsOf.get(page.id) ?? []) {
        const key = attachmentKey(attachment.pageId, attachment.id);
        if (attachment.fileSize > this.limits.blobBytes) {
          this.unpublished.set(key, 'oversized');
          this.property('attachment:oversized', 'substituted');
          continue;
        }
        confirmed += 1;
        try {
          await downloadLocation(this.client, attachment, this.secrets);
        } catch (error) {
          if (!isForbiddenOrMissing(error)) asSourceFailure(error);
          unavailable += 1;
          this.unpublished.set(key, 'unavailable');
          this.property('attachment:unavailable', 'substituted');
        }
      }
    }
    const blocked = confirmed >= CONFIRMED_ATTACHMENTS_LIMIT && unavailable === confirmed;
    if (blocked) this.client.shape(CONFLUENCE_REQUESTS.attachmentsDownload, 'attachments.unavailable', 'inconsistent', '');
    return blocked;
  }

  private referenceContext(): ReferenceContext {
    const pages = [...this.index.entities.values()]
      .filter((entity) => entity.kind === 'page')
      .map((entity) => ({ id: entity.id, spaceKey: this.index.spaces.get(entity.spaceId)?.key ?? '', title: entity.title }));
    const attachments: AttachmentTarget[] = [...this.index.attachments.values()].map((attachment) => {
      const unpublished = this.unpublished.get(attachmentKey(attachment.pageId, attachment.id));
      return {
        id: attachment.id,
        pageId: attachment.pageId,
        version: attachment.version,
        filename: scrubText(attachment.filename),
        sizeBytes: attachment.fileSize,
        ...(unpublished && { unpublished }),
      };
    });
    const context = createReferenceContext({ site: this.client.site, pages, attachments, people: new Map() });
    // The names are added as the people are read.
    return { ...context, people: this.people };
  }

  /** Sends a person record for each account not seen before. */
  private async sendPeople(ids: readonly (string | null)[]): Promise<void> {
    const unseen = [...new Set(ids)].filter((id): id is string => id !== null && !this.personDigests.has(id));
    if (unseen.length === 0) return;
    const back = this.current;
    this.phase('people');
    for (const accountId of unseen) {
      const person = await readPerson(this.client, accountId);
      this.budget.chargePersistent(indexEntryCharge(accountId, person.displayName, person.digest));
      this.personDigests.set(accountId, person.digest);
      this.people.set(accountId, oneLine(person.displayName));
      for (const { field } of person.missingAttributes) this.missingPersonAttributes.add(field);
      await this.sink.record({
        kind: 'person',
        ref: encodeBundleRef('person', accountId),
        displayName: person.displayName,
        ...(person.email !== null && { email: person.email }),
        missingAttributes: person.missingAttributes,
      });
    }
    this.phase(back);
  }

  /**
   * A body this source writes itself, through the converter so that titles are escaped like any text. With the id of a
   * page, the lines of its attachments that are not imported follow.
   */
  private notice(record: PageRecord, lines: { heading?: string; text?: string }, pageId = '0'): Body {
    const storage = `${lines.heading === undefined ? '' : `<h1>${escapeXml(lines.heading)}</h1>`}${lines.text === undefined ? '' : `<p>${escapeXml(lines.text)}</p>`}`;
    const converted = convertStorage(
      { id: pageId, spaceKey: '', revision: record.currentRevision },
      parseStorage(storage, this.limits),
      this.context,
      this.limits,
    );
    return { body: converted.body, written: converted.written };
  }

  private async placeholderBody(entity: IndexedEntity, record: PageRecord, notes: ImportDiagnostic['id'][]): Promise<Body> {
    const at = { sourceRef: record.currentRevision, sourceLocation: 'page' };
    if (entity.kind === 'folder') {
      notes.push(
        await this.diagnose('body_conversion', {
          ...at,
          detailKey: 'folder',
          information: 'transformed',
          message: 'A folder is written as a page of its title.',
        }),
      );
      return this.notice(record, { heading: record.title });
    }
    if (entity.kind === 'other') {
      notes.push(
        await this.diagnose('body_conversion', {
          ...at,
          detailKey: 'unsupported-kind',
          message: 'Content of a kind that is not supported is not imported, and whether it has children cannot be checked.',
        }),
      );
      return this.notice(record, { text: '[Confluence: 対応していない種類の内容は取り込まれていません]' });
    }
    const { kind } = entity;
    notes.push(await this.diagnose('body_conversion', { ...at, detailKey: kind, message: `The content of a ${kind} is not imported.` }));
    return this.notice(record, { heading: record.title, text: `[Confluence: ${kind} の内容は取り込まれていません]` });
  }

  private async emitPage(key: EntityKey, record: PageRecord): Promise<void> {
    const entity = this.index.entities.get(key) as IndexedEntity;
    const revisionAuthorId = entity.version?.authorId ?? null;
    let storage = '';
    if (entity.kind === 'page') {
      let page: Awaited<ReturnType<ConfluenceClient['getPage']>>;
      try {
        page = await this.client.getPage(entity.id, { body: true });
      } catch (error) {
        page = asSourceFailure(error, 'import.source.changed');
      }
      if (metadataDigest(page) !== entity.digest) throw new ImportSourceFailureError('import.source.changed');
      storage = page.body as string;
      this.budget.chargePersistent(indexEntryCharge(entity.id));
      this.bodyDigests.set(entity.id, sha256Hex(Buffer.from(storage, 'utf8')));
    }
    await this.sendPeople([entity.authorId, revisionAuthorId]);

    const notes: string[] = [];
    const converted = await this.bodyOf(entity, record, storage, notes);
    const written = entity.version?.createdAt ? bundleDate(entity.version.createdAt) : null;
    const created = entity.createdAt === null ? null : bundleDate(entity.createdAt);
    const revision: RevisionRecord = {
      ...this.draftRevision(record, converted.body.body),
      author: revisionAuthorId === null ? null : encodeBundleRef('person', revisionAuthorId),
      date: written?.date ?? null,
      dateKnown: written !== null,
    };
    await this.sink.record(record);
    await this.sink.record(revision);
    for (const link of converted.links) await this.sink.record(link);
    for (const diagnostic of converted.diagnostics) await this.sink.record(diagnostic);

    const pageRef = record.ref;
    if (record.creator === null) await this.diagnose('missing_author', { sourceRef: pageRef });
    if (revision.author === null) await this.diagnose('missing_author', { sourceRef: revision.ref });
    if (created === null) await this.diagnose('missing_dates', { sourceRef: pageRef });
    if (written === null) await this.diagnose('missing_dates', { sourceRef: revision.ref });
    if (created?.reduced) await this.precision(pageRef, entity.createdAt as string);
    if (written?.reduced) await this.precision(revision.ref, entity.version?.createdAt as string);
    await this.diagnose('missing_history', {
      sourceRef: pageRef,
      message: `Current version: ${entity.version?.number ?? 'unknown'}; prior versions not requested`,
    });
    if (record.parentMissing) await this.diagnose('missing_parent', { sourceRef: pageRef });
    if (this.index.notes.projected.has(key)) await this.diagnose('hierarchy_projection', { sourceRef: pageRef });
    if (this.index.notes.shortened.has(key)) await this.diagnose('path_shortened', { sourceRef: pageRef });
    const loss = await this.diagnose('missing_permission', { sourceRef: pageRef });
    await emitPolicy(this.sink, pageRef, loss);
    if (entity.kind !== 'page') return;
    for (const attachment of this.attachmentsOf.get(entity.id) ?? []) {
      const reason = this.unpublished.get(attachmentKey(attachment.pageId, attachment.id));
      if (!reason) continue;
      await this.diagnose(reason === 'oversized' ? 'oversized_file' : 'unavailable_file', {
        sourceRef: pageRef,
        sourceLocation: `attachment:${attachment.id}`,
        detailKey: attachment.id,
      });
      await this.diagnose('body_conversion', {
        sourceRef: revision.ref,
        sourceLocation: `attachment:${attachment.id}`,
        detailKey: 'attachment-line',
        message: 'An attachment that is not imported is named at the end of the page.',
      });
    }
  }

  private async precision(sourceRef: ImportDiagnostic['sourceRef'] & string, value: string): Promise<void> {
    await this.diagnose('date_precision', { sourceRef, message: `The original time ${value} was rounded down to milliseconds.` });
  }

  private async bodyOf(
    entity: IndexedEntity,
    record: PageRecord,
    storage: string,
    notes: string[],
  ): Promise<{ body: Body; links: Parameters<ImportSink['record']>[0][]; diagnostics: ImportDiagnostic[] }> {
    const plain = (body: Body) => {
      const revision = this.draftRevision(record, body.body);
      const linked = linkBody(revision, body.written, this.context);
      return { body, links: [...linked.links], diagnostics: [...linked.diagnostics] };
    };
    const at = { sourceRef: record.currentRevision, sourceLocation: 'page' };
    if (entity.kind !== 'page') return plain(await this.placeholderBody(entity, record, notes));

    const live = entity.subtype === 'live';
    if (live) this.property('subtype:live', 'substituted');
    else if (entity.subtype === 'page') this.property('subtype:page', 'substituted');
    if (live) {
      await this.diagnose('body_conversion', { ...at, detailKey: 'live-doc', information: 'transformed', message: 'A live doc is read like a page.' });
      if (storage === '') return plain(this.notice(record, { text: '[Confluence: live doc の本文が空で返りました]' }, entity.id));
    }

    const failed = async () => {
      this.property('conversion:failed', 'unsupported');
      await this.diagnose('body_conversion', {
        ...at,
        detailKey: 'unconvertible',
        message: 'The body of this page could not be converted.',
        conversionKind: 'unreadable',
      });
      return plain(this.notice(record, { text: '[Confluence: このページの本文は変換できませんでした]' }, entity.id));
    };

    let tree: ReturnType<typeof parseStorage>;
    let ids: readonly string[];
    try {
      tree = parseStorage(storage, this.limits);
      ids = collectUserIds(tree);
    } catch (error) {
      if (!unconvertible(error)) throw error;
      return failed();
    }
    await this.sendPeople(ids);

    let converted: ConvertedBody;
    let linked: ReturnType<typeof linkBody>;
    try {
      const spaceKey = this.index.spaces.get(entity.spaceId)?.key ?? '';
      converted = convertStorage({ id: entity.id, spaceKey, revision: record.currentRevision as RevisionRecord['ref'] }, tree, this.context, this.limits);
      linked = linkBody(this.draftRevision(record, converted.body), converted.written, this.context);
    } catch (error) {
      if (!unconvertible(error)) throw error;
      return failed();
    }
    this.reportConversions(converted);
    return {
      body: converted,
      links: [...linked.links],
      diagnostics: [...linked.diagnostics, ...converted.diagnostics],
    };
  }

  private draftRevision(record: PageRecord, body: string): RevisionRecord {
    return {
      kind: 'revision',
      ref: record.currentRevision as RevisionRecord['ref'],
      page: record.ref,
      author: null,
      ordinal: 0,
      current: true,
      date: null,
      dateKnown: false,
      historicalAccess: null,
      body,
      bodySha256: sha256Hex(Buffer.from(body, 'utf8')),
    };
  }

  /** Counts of what was handled, never a value of the source. */
  private reportConversions(converted: ConvertedBody): void {
    if (converted.removedCredentialUrls > 0) this.property('url:credential', 'substituted', converted.removedCredentialUrls);
    if (!this.request.observe) return;
    const counts = new Map<string, { category: 'element' | 'macro'; kind: string; result: ConvertedBody['conversions'][number]['result']; count: number }>();
    for (const { category, kind, result } of converted.conversions) {
      const key = JSON.stringify([category, kind, result]);
      const entry = counts.get(key);
      if (entry) entry.count += 1;
      else counts.set(key, { category, kind, result, count: 1 });
    }
    for (const { count, ...item } of counts.values()) this.observeConversion(item, count);
  }

  private async emitAttachments(key: EntityKey, record: PageRecord): Promise<void> {
    const entity = this.index.entities.get(key) as IndexedEntity;
    if (entity.kind !== 'page') return;
    for (const attachment of this.attachmentsOf.get(entity.id) ?? []) {
      if (this.unpublished.has(attachmentKey(attachment.pageId, attachment.id))) continue;
      await this.sendPeople([attachment.authorId]);
      const ref = attachmentRef(attachment.id, attachment.version);
      const blob = await downloadAttachment({ client: this.client, secrets: this.secrets, sink: this.sink, limits: this.limits }, attachment);
      await this.sink.record({
        kind: 'attachment',
        ref,
        page: record.ref,
        author: attachment.authorId === null ? null : encodeBundleRef('person', attachment.authorId),
        filename: scrubText(attachment.filename),
        declaredMime: attachment.mediaType === null ? null : scrubText(attachment.mediaType),
        size: blob.size,
        sha256: blob.sha256,
        accessCoverage: 'absent',
        accessEvidence: [ACCESS_EVIDENCE],
      });
      this.publishedAttachments += 1;
      if (attachment.authorId === null) await this.diagnose('missing_author', { sourceRef: ref });
      if (attachment.createdAt === null) await this.diagnose('missing_dates', { sourceRef: ref });
      const loss = await this.diagnose('missing_permission', { sourceRef: ref });
      await emitPolicy(this.sink, ref, loss);
    }
  }

  private async emitSelectionNotes(records: ReadonlyMap<EntityKey, PageRecord>): Promise<string[]> {
    const coverage = await this.diagnose('coverage_limit');
    const snapshot = await this.diagnose('snapshot_limit');
    if (this.publishedAttachments === 0) await this.diagnose('missing_permissions_scope');
    for (const field of this.missingPersonAttributes) await this.diagnose('person_attributes', { detailKey: field });
    for (const kind of UNAVAILABLE_KINDS) await this.diagnose('unavailable_page_data', { detailKey: kind, message: `Omitted ${kind}: count unknown` });
    for (const spaceId of this.index.emptySpaces) await this.diagnose('empty_space', { sourceLocation: `space:${spaceId}`, detailKey: spaceId });
    for (const spaceId of this.index.notes.missingHomepage) {
      await this.diagnose('missing_homepage', { sourceLocation: `space:${spaceId}`, detailKey: spaceId });
    }
    for (const { type, id, parent } of this.index.omitted.values()) {
      const entity = this.index.entities.get(parent) as IndexedEntity;
      const child = `child:${scrubText(type)}:${id}`;
      const onPage = entity.kind === 'page';
      await this.diagnose('omitted_data', {
        ...(onPage ? { sourceRef: records.get(parent)?.ref } : {}),
        sourceLocation: onPage ? child : `space:${entity.spaceId}/${child}`,
        omittedDataKind: scrubText(type),
      });
    }
    return [coverage, snapshot];
  }
}

async function read(request: ImportReadRequest, sink: ImportSink, runtime?: SourceRuntime): Promise<ImportReadResult> {
  const { limits, source } = request;
  if (request.checkpoint !== null) throw new ImportCheckpointInvalidError();
  const selection = parseSelection(request.selection, limits);
  if (
    source.kind !== SOURCE_KIND ||
    source.instance !== selection.instance ||
    source.dataset !== selection.dataset ||
    source.adapter.name !== NAME ||
    source.adapter.version !== version ||
    source.contractVersion !== '1.0'
  ) {
    throw new ImportSourceFailureError('import.source.invalid_selection');
  }
  const connection = await connect(request, runtime);
  const run = new Run(request, sink, connection, new RetainedBudget(limits.indexBudgetBytes));
  try {
    return await run.execute();
  } catch (error) {
    return asSourceFailure(error);
  }
}

/** `runtime` replaces the network and the clock in tests. */
export function createConfluenceImporter(runtime?: SourceRuntime): ImportCapability {
  return {
    sourceKind: SOURCE_KIND,
    adapter: { name: NAME, version },
    contractVersions: ['1.0'],
    inputs: ['api'],
    observation: CONFLUENCE_OBSERVATION,
    check: (request) => check(request, runtime),
    read: (request, sink) => read(request, sink, runtime),
  };
}

export const confluenceImporter: ImportCapability = createConfluenceImporter();
