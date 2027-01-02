import { createHash } from 'node:crypto';
import { addAbortSignal, type Readable } from 'node:stream';
import type { SearchDriver } from '@crowi/plugin-api';
import { type Model, Types } from 'mongoose';
import sharp from 'sharp';
import type Crowi from 'src/crowi';
import { isSearchAvailable } from 'src/hono/handlers/search';
import type { PageDocument } from 'src/models/page';
import { chunked } from 'src/models/page-list-read-filter';
import type { RevisionDocument } from 'src/models/revision';
import { isValidAttachmentDisplayDerivative } from 'src/repository/import-attachment-repository';
import { createMongoosePageRepository } from 'src/repository/mongoose/page-repository';
import type {
  CurrentImportPageEvidence,
  CurrentPageCheck,
  FinishCheckResult,
  ImportCheckCode,
  ImportReadChecks,
  ImportSearchRebuild,
  ImportSearchSample,
} from 'src/service/import/import-finish-checks';
import { compareUtf8 } from 'src/service/import/plan-allocation';
import type { AttachmentPlan, ImportPlan, PagePlan, PlanRef, TargetId } from 'src/service/import/plan-types';
import { isWithinSegment } from 'src/service/page-access/anchor-resolver';
import { inspectCutoverSearchConfiguration } from 'src/service/page-access/cutover-search';
import { readSearchViewer, readViewer } from 'src/service/page-authorization-read';
import { issuePageListScope } from 'src/service/page-list-read-authorizer';
import { openSearchMaintenanceContext } from 'src/service/page-search-work';
import { checkAttachmentUpload } from 'src/util/attachment-upload-policy';
import { isMissingFileError } from 'src/util/file-uploader';
import { resolveMaxInputPixels, TARGET_MAX_WIDTH } from 'src/util/image-display-derivative';
import { PAGE_LIST_PAGE_SELECT } from 'src/util/page-list-projection';
import { runSearchRebuild } from 'src/util/search-rebuild';
import { createPageListReadAuthorizer } from './page-list-read-authorizer';

/**
 * Reads back what an import stored the way its readers reach it: the targets of the links and the backlink rows, the
 * bytes of the attachments, the page list and the search. Nothing here writes a row or a file; the only write is the
 * search driver rebuilding its own index. A stop throws, a difference is a result with a fixed code, and neither
 * carries a message, a path or a storage key.
 */

const LOOKUP_BATCH = 200;
const PAGE_SIZE = 100;
const SEARCH_MAX_PAGES = 100;
const SEARCH_TOKENS = 3;
const INDEX_ENTRY_BYTES = 256;

class SearchDriverFailure extends Error {}

const failed = (code: ImportCheckCode, subjectId: TargetId | null) => ({ kind: 'failed' as const, code, subjectId });
const ok = (count: number): FinishCheckResult => ({ kind: 'ok', count });

/** The parent folder of an ordinary page, or a portal's own path. */
const searchPrefix = (path: string): string => (path.endsWith('/') ? path : path.slice(0, path.lastIndexOf('/') + 1));

/** What to search a page by, most specific first: its path, the path as a phrase, then the longest words of its name. */
function searchQueries(path: string): string[] {
  const leaf = path.split('/').filter(Boolean).pop() ?? '';
  const words = [...new Set(leaf.match(/[\p{L}\p{N}]+/gu) ?? [])].sort((a, b) => [...b].length - [...a].length || compareUtf8(a, b));
  return [...new Set([path, ...(path.includes('"') ? [] : [`"${path}"`]), ...words.slice(0, SEARCH_TOKENS)])];
}

export function createImportReadChecks(input: {
  crowi: Crowi;
  plan: Readonly<ImportPlan>;
  configuredSearchDriver: string | null;
  stopSignal?: AbortSignal;
  charge?: (bytes: number) => void;
}): ImportReadChecks {
  const { crowi, plan, stopSignal } = input;
  const configuredSearchDriver = input.configuredSearchDriver || null;
  const stopped = () => stopSignal?.throwIfAborted();
  const charge = (...texts: string[]) => input.charge?.(texts.reduce((bytes, text) => bytes + Buffer.byteLength(text) * 2, INDEX_ENTRY_BYTES));

  const pagesByRef = new Map<PlanRef, PagePlan>();
  const pagesById = new Map<TargetId, PagePlan>();
  for (const page of plan.pages) {
    charge(page.path);
    pagesByRef.set(page.ref, page);
    pagesById.set(page.pageId, page);
  }
  const revisionIds = new Map<PlanRef, TargetId>();
  for (const revision of plan.revisions) {
    if (!revision.selected) continue;
    charge(revision.ref);
    revisionIds.set(revision.ref, revision.revisionId);
  }
  const attachments = new Map<PlanRef, AttachmentPlan>();
  for (const attachment of plan.attachments) {
    charge(attachment.ref);
    attachments.set(attachment.ref, attachment);
  }
  const people = new Map<PlanRef, { userId: TargetId; username: string }>();
  for (const { ref, step } of plan.people) {
    const person = step.kind === 'person.create' ? step : step.expected;
    charge(ref, person.username);
    people.set(ref, { userId: person.userId, username: person.username });
  }

  /** A stop always throws; any other failure the check did not name is `unavailable`. */
  const guarded = async <T>(run: () => Promise<T>, unavailable: () => T): Promise<T> => {
    stopped();
    try {
      const result = await run();
      stopped();
      return result;
    } catch {
      stopped();
      return unavailable();
    }
  };
  const check = (subjectId: TargetId | null, run: () => Promise<FinishCheckResult>) => guarded(run, () => failed('check-unavailable', subjectId));

  const driverNamesAgree = () => configuredSearchDriver === (plan.target.search?.driverName || null);
  const registeredName = (driver: SearchDriver): string | null => {
    const registry = crowi.getPlugins().search;
    return registry.list().find((entry) => registry.get(entry.driverName) === driver)?.driverName ?? null;
  };

  // ---------------------------------------------------------------------------------------------
  // Link targets and backlinks
  // ---------------------------------------------------------------------------------------------

  /** The first planned target whose row is not there as planned. */
  async function missingTarget(
    modelName: 'Page' | 'User' | 'Attachment',
    field: 'path' | 'username' | 'page',
    expected: ReadonlyMap<TargetId, string>,
  ): Promise<TargetId | null> {
    for (const ids of chunked([...expected.keys()], LOOKUP_BATCH)) {
      stopped();
      const model = crowi.model(modelName) as unknown as Model<unknown>;
      const rows = (await model
        .find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) } })
        .select(`_id ${field}`)
        .read('primary')
        .lean()
        .exec()) as unknown as Record<string, unknown>[];
      const found = new Map(rows.map((row) => [String(row._id), String(row[field])]));
      const missing = ids.find((id) => found.get(id) !== expected.get(id));
      if (missing !== undefined) return missing;
    }
    return null;
  }

  /** The planned targets the links of a page must reach, by kind; a link nothing planned answers is a failure. */
  function targetsOf(evidence: CurrentImportPageEvidence) {
    const pages = new Map<TargetId, string>();
    const users = new Map<TargetId, string>();
    const files = new Map<TargetId, string>();
    const linkedPages = new Map<string, PagePlan>();
    for (const link of evidence.links) {
      const { disposition, classification, targetRef } = link;
      if (disposition === 'inert' || disposition === 'excluded-revision') continue;
      if (disposition === 'retain-external' && classification === 'external') continue;
      if ((disposition !== 'rewrite' && disposition !== 'drop-fragment') || classification !== 'source' || targetRef === null) return null;
      const page = pagesByRef.get(targetRef);
      const person = people.get(targetRef);
      const attachment = attachments.get(targetRef);
      if (page) {
        pages.set(page.pageId, page.path);
        linkedPages.set(link.ref, page);
      } else if (person) users.set(person.userId, person.username);
      else if (attachment) files.set(attachment.attachmentId, attachment.pageId);
      else return null;
    }
    return { pages, users, files, linkedPages };
  }

  /** The page whose heading fragment does not lead to the current revision it was written for. */
  function brokenFragment(evidence: CurrentImportPageEvidence, linkedPages: ReadonlyMap<string, PagePlan>): { pageId: TargetId | null } | null {
    const anchors = new Set((evidence.meta?.toc ?? []).map((entry) => entry.anchorId));
    for (const fragment of evidence.fragments) {
      const page = linkedPages.get(fragment.link);
      if (!page) return { pageId: null };
      const revisionId = revisionIds.get(fragment.targetRevision);
      const own = page.pageId === evidence.page.pageId;
      const current = own ? evidence.currentRevisionId : page.currentRevisionId;
      if (revisionId === undefined || revisionId !== current) return { pageId: page.pageId };
      // The headings of another page are vouched for by the body check of that page.
      if (own && !anchors.has(fragment.anchorId)) return { pageId: page.pageId };
    }
    return null;
  }

  // ---------------------------------------------------------------------------------------------
  // Attachment bytes
  // ---------------------------------------------------------------------------------------------

  /** Reads a stored object up to `limit` bytes; null when it is missing or longer. The stream never outlives this. */
  async function readObject(key: string, limit: number, onChunk: (chunk: Buffer) => void): Promise<number | null> {
    const driver = crowi.getPlugins().active.storage;
    if (!driver) throw new Error('no storage driver');
    stopped();
    let opened: Readable | undefined;
    try {
      const stream = await driver.get(key);
      opened = stream;
      stream.on('error', () => undefined);
      if (stopSignal) addAbortSignal(stopSignal, stream);
      stopped();
      let size = 0;
      for await (const chunk of stream) {
        stopped();
        const bytes = Buffer.from(chunk as Buffer);
        size += bytes.length;
        if (size > limit) return null;
        onChunk(bytes);
      }
      return size;
    } catch (err) {
      if (isMissingFileError(err)) return null;
      throw err;
    } finally {
      opened?.destroy();
    }
  }

  async function isPlannedPreview(bytes: Buffer, display: { format?: unknown; width?: unknown }): Promise<boolean> {
    try {
      const image = sharp(bytes, { limitInputPixels: resolveMaxInputPixels(), failOn: 'warning' });
      const { format, width } = await image.metadata();
      // Decodes every pixel, so a truncated or damaged preview fails here.
      await image.stats();
      return `image/${format}` === display.format && width === display.width && width <= TARGET_MAX_WIDTH;
    } catch {
      return false;
    }
  }

  async function checkBlob(entry: Readonly<AttachmentPlan>): Promise<FinishCheckResult> {
    const mismatch = failed('blob-mismatch', entry.attachmentId);
    const row = (await crowi.model('Attachment').findById(entry.attachmentId).select('page filePath derivatives').read('primary').lean().exec()) as unknown as {
      page?: unknown;
      filePath?: unknown;
      derivatives?: { display?: Record<string, unknown> };
    } | null;
    // Delivery reads the key the row holds, so that key has to be the one checked below.
    if (!row || String(row.page) !== entry.pageId || row.filePath !== entry.blobKey) return mismatch;
    const { upload } = plan.target;
    const allowed = checkAttachmentUpload({ effective: entry.effectiveMime }, entry.size, upload.maxBytes);
    if (!allowed.mimeAllowed || !allowed.sizeAllowed || !upload.allowedMime.includes(entry.effectiveMime)) return mismatch;

    const hash = createHash('sha256');
    const size = await readObject(entry.blobKey, entry.size, (chunk) => hash.update(chunk));
    if (size !== entry.size || hash.digest('hex') !== entry.sha256) return mismatch;

    const display = row.derivatives?.display ?? {};
    if (!isValidAttachmentDisplayDerivative(entry, display)) return mismatch;
    if (display.mode !== 'resized') return ok(1);
    // The generator never keeps a preview that is not smaller than the original.
    const previewSize = display.size;
    if (typeof previewSize !== 'number' || !Number.isSafeInteger(previewSize) || previewSize <= 0 || previewSize >= entry.size) return mismatch;
    const chunks: Buffer[] = [];
    const read = await readObject(display.filePath as string, previewSize, (chunk) => chunks.push(chunk));
    if (read !== previewSize || !(await isPlannedPreview(Buffer.concat(chunks), display))) return mismatch;
    return ok(2);
  }

  // ---------------------------------------------------------------------------------------------
  // Page list
  // ---------------------------------------------------------------------------------------------

  async function checkList(actorId: TargetId, expected: ReadonlySet<TargetId>): Promise<FinishCheckResult> {
    const mismatch = failed('list-mismatch', actorId);
    const scope = await issuePageListScope(createPageListReadAuthorizer(crowi), { actorId, lifecycle: 'live' });
    const pages = createMongoosePageRepository(crowi.model('Page'), crowi);
    const seen = new Set<string>();
    let matched = 0;
    let offset = 0;
    let total: number | null = null;
    // Read to the end whatever is expected: an actor who should see nothing is checked by the same walk.
    do {
      stopped();
      const result = await pages.listReadable(plan.prefix, scope, { limit: PAGE_SIZE, offset, sort: 'path', order: 'asc', excludeIds: [] });
      total ??= result.total;
      if (result.total !== total) return mismatch;
      if (result.rows.length === 0) break;
      for (const row of result.rows) {
        if (seen.has(row.id)) return mismatch;
        seen.add(row.id);
        // The prefix is a literal one, so it also lists siblings such as `/a-old` for `/a`.
        if (!isWithinSegment(row.path, plan.prefix)) continue;
        if (!expected.has(row.id) || pagesById.get(row.id)?.path !== row.path) return mismatch;
        matched++;
      }
      offset += result.rows.length;
    } while (offset < (total ?? 0));
    return offset === total && matched === expected.size ? ok(matched) : mismatch;
  }

  // ---------------------------------------------------------------------------------------------
  // Search
  // ---------------------------------------------------------------------------------------------

  async function actorViewer(actorId: TargetId, username: string) {
    const searchViewer = await readSearchViewer(crowi, new Types.ObjectId(actorId), 'read', { lifecycle: 'any' });
    const { authorization, authority } = searchViewer;
    return { searchViewer, query: { viewer: { id: actorId, username }, authorization: { level: 'read' as const, authority, ...authorization } } };
  }

  /** Every raw hit of one query. Null when the paging does not add up to the total it reports. */
  async function readHits(actor: Awaited<ReturnType<typeof actorViewer>>, q: string, pathPrefix: string): Promise<{ id: string; path: string }[] | null> {
    const driver = crowi.getSearcher() as SearchDriver;
    const hits: { id: string; path: string }[] = [];
    const seen = new Set<string>();
    let total: number | null = null;
    for (let page = 1; page <= SEARCH_MAX_PAGES; page++) {
      stopped();
      let result: Awaited<ReturnType<SearchDriver['query']>>;
      try {
        result = await driver.query({ q, page, limit: PAGE_SIZE, pathPrefix, ...actor.query });
      } catch {
        throw new SearchDriverFailure();
      }
      stopped();
      if (!Number.isSafeInteger(result.total) || result.total < 0 || (total !== null && result.total !== total)) return null;
      total = result.total;
      for (const { id, path } of result.hits) {
        if (seen.has(id)) return null;
        seen.add(id);
        hits.push({ id, path });
      }
      if (hits.length === total) return hits;
      if (hits.length > total || result.hits.length === 0) return null;
    }
    return null;
  }

  /** Whether the search route would hand the hit on: readable now, published and not a redirect. */
  async function hydrates(actor: Awaited<ReturnType<typeof actorViewer>>, actorId: TargetId, pageId: TargetId): Promise<boolean> {
    const viewer = await readViewer(crowi, new Types.ObjectId(actorId), 'read', { lifecycle: 'any' }, actor.searchViewer.viewer);
    if (viewer.authority !== actor.searchViewer.authority) throw new Error('the authority changed');
    const Page = crowi.model('Page');
    const [page] = (await Page.findListByPageIds([new Types.ObjectId(pageId)], { limit: 1, select: PAGE_LIST_PAGE_SELECT }, viewer)) as PageDocument[];
    return page !== undefined && page.redirectTo == null && page.isPublished();
  }

  async function checkSearch(sample: ImportSearchSample): Promise<FinishCheckResult> {
    const { pageId, path, readerId, nonReader } = sample;
    const mismatch = failed('search-mismatch', pageId);
    const nonReaderId = nonReader.kind === 'absent' ? null : nonReader.id;
    const ids = [readerId, ...(nonReaderId === null ? [] : [nonReaderId])];
    const rows = (await crowi
      .model('User')
      .find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) } })
      .select('_id username')
      .read('primary')
      .lean()
      .exec()) as unknown as { _id: unknown; username?: unknown }[];
    const usernames = new Map(rows.map((row) => [String(row._id), String(row.username)]));
    if (!ids.every((id) => usernames.has(id))) return mismatch;

    const reader = await actorViewer(readerId, usernames.get(readerId) as string);
    const pathPrefix = searchPrefix(path);
    let found: string | undefined;
    for (const q of searchQueries(path)) {
      const hits = await readHits(reader, q, pathPrefix);
      if (hits === null) return mismatch;
      if (hits.some((hit) => hit.id === pageId && hit.path === path)) {
        found = q;
        break;
      }
    }
    if (found === undefined || !(await hydrates(reader, readerId, pageId))) return mismatch;

    // Nobody is created for this: an id no user has stands in when the wiki has nobody who cannot read the page.
    const outsider =
      nonReaderId === null ? await actorViewer(new Types.ObjectId().toHexString(), '') : await actorViewer(nonReaderId, usernames.get(nonReaderId) as string);
    const leaked = await readHits(outsider, found, pathPrefix);
    if (leaked === null || leaked.some((hit) => hit.id === pageId)) return mismatch;
    return { kind: 'ok', count: 1, sample: { pageId, readerId, nonReaderId, nonReaderKind: nonReader.kind } };
  }

  return {
    rebuildSearch: () =>
      guarded<ImportSearchRebuild>(
        async () => {
          const unavailable = { kind: 'failed' as const, code: 'search-unavailable' as const };
          if (!driverNamesAgree()) return unavailable;
          const driver = crowi.getPlugins().active.search;
          if (!driver) return { kind: 'ok', search: 'not-applicable' };
          if (registeredName(driver) !== configuredSearchDriver || driver.supportsAuthorizationFilter !== true) return unavailable;
          if (typeof driver.rebuild !== 'function') {
            // Having no rebuild says nothing about whether the driver keeps an index.
            const configuration = await inspectCutoverSearchConfiguration(crowi);
            return configuration.kind === 'mongo-live' ? { kind: 'ok', search: 'live-query' } : unavailable;
          }
          stopped();
          try {
            await runSearchRebuild(crowi, openSearchMaintenanceContext({ isolation: 'isolated-index' }));
          } catch {
            return { kind: 'failed', code: 'search-failed' };
          }
          return { kind: 'ok', search: 'rebuilt' };
        },
        () => ({ kind: 'failed', code: 'search-unavailable' }),
      ),

    verifyCurrentPage: (evidence) =>
      guarded<CurrentPageCheck>(
        async () => {
          const targets = targetsOf(evidence);
          if (!targets) return failed('link-target-missing', null);
          const missing =
            (await missingTarget('Page', 'path', targets.pages)) ??
            (await missingTarget('User', 'username', targets.users)) ??
            (await missingTarget('Attachment', 'page', targets.files));
          if (missing !== null) return failed('link-target-missing', missing);
          const broken = brokenFragment(evidence, targets.linkedPages);
          if (broken) return failed('link-target-missing', broken.pageId);
          stopped();
          const backlinks = await crowi.model('Backlink').computeBacklinkTargets({
            _id: new Types.ObjectId(evidence.page.pageId),
            path: evidence.page.path,
            revision: {
              _id: new Types.ObjectId(evidence.currentRevisionId),
              body: evidence.body,
              meta: evidence.meta as RevisionDocument['meta'],
            },
          });
          return { kind: 'ok', backlinkTargets: backlinks.map((id) => id.toHexString()) };
        },
        () => failed('check-unavailable', evidence.page.pageId),
      ),

    verifyBacklinkRows: (pageId, revisionId, targets) =>
      check(pageId, async () => {
        const rows = (await crowi
          .model('Backlink')
          .find({ fromPage: new Types.ObjectId(pageId) })
          .select('page fromRevision')
          .read('primary')
          .lean()
          .exec()) as unknown as { page?: unknown; fromRevision?: unknown }[];
        const expected = new Set(targets);
        const stored = new Set(rows.map((row) => String(row.page)));
        const same =
          rows.length === expected.size &&
          stored.size === expected.size &&
          rows.every((row) => String(row.fromRevision) === revisionId && expected.has(String(row.page)));
        return same ? ok(rows.length) : failed('backlink-mismatch', pageId);
      }),

    verifyBlob: (entry) => check(entry.attachmentId, () => checkBlob(entry)),

    verifyList: (actorId, expected) => check(actorId, () => checkList(actorId, expected)),

    verifySearch: (selection) => {
      const pageId = selection.kind === 'sample' ? selection.sample.pageId : null;
      return check(pageId, async () => {
        if (selection.kind === 'no-pages') return { kind: 'not-checked', reason: 'no-pages', count: 0 };
        if (!driverNamesAgree()) return failed('search-unavailable', pageId);
        const driver = crowi.getSearcher();
        if (!driver) return { kind: 'not-checked', reason: 'search-disabled', count: 0 };
        if (registeredName(driver) !== configuredSearchDriver || !isSearchAvailable(driver)) return failed('search-unavailable', pageId);
        if (selection.kind !== 'sample') return failed('search-mismatch', null);
        try {
          return await checkSearch(selection.sample);
        } catch (err) {
          if (err instanceof SearchDriverFailure) return failed('search-failed', pageId);
          throw err;
        }
      });
    },
  };
}
