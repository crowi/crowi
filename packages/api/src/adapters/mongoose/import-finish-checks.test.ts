import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { Types } from 'mongoose';
import sharp from 'sharp';
import { createImportReadChecks } from 'src/adapters/mongoose/import-finish-checks';
import type { CurrentImportPageEvidence } from 'src/service/import/import-finish-checks';
import type { AttachmentPlan, ImportPlan, LinkPlan, PagePlan } from 'src/service/import/plan-types';
import { collectionOf, insertRawPage, makeUser } from 'src/test/authorization-fixtures';
import { hexId } from 'src/test/import-fixtures';
import { crowi, uploadRoot } from 'src/test/setup';
import { writeAt } from 'src/test/storage-driver-test-support';

const UPLOAD = { maxBytes: 1_000_000, allowedMime: ['image/jpeg'] };

const planOf = (parts: Partial<Record<'pages' | 'revisions' | 'attachments' | 'people', unknown[]>> = {}): ImportPlan =>
  ({
    prefix: '/finish',
    pages: [],
    revisions: [],
    attachments: [],
    people: [],
    target: { upload: UPLOAD, search: null },
    ...parts,
  }) as unknown as ImportPlan;

const checksOf = (plan: ImportPlan, extra: { stopSignal?: AbortSignal; charge?: (bytes: number) => void } = {}) =>
  createImportReadChecks({ crowi, plan, configuredSearchDriver: null, ...extra });

const pagePlan = (ref: string, pageId: Types.ObjectId, path: string): PagePlan =>
  ({ ref, pageId: pageId.toHexString(), path, currentRevisionId: hexId() }) as unknown as PagePlan;

const link = (ref: string, targetRef: string | null, overrides: Partial<LinkPlan> = {}): LinkPlan =>
  ({ ref, targetRef, classification: 'source', disposition: 'rewrite', ...overrides }) as unknown as LinkPlan;

/** Everything the checks could write to: the rows and the stored files. */
const snapshot = async () => ({
  pages: await collectionOf('pages').find({}).sort({ _id: 1 }).toArray(),
  users: await collectionOf('users').find({}).sort({ _id: 1 }).toArray(),
  backlinks: await crowi.model('Backlink').find({}).sort({ _id: 1 }).lean(),
  attachments: await crowi.model('Attachment').find({}).sort({ _id: 1 }).lean(),
});

afterEach(async () => {
  jest.restoreAllMocks();
  await collectionOf('pages').deleteMany({});
  await crowi.model('Backlink').deleteMany({});
  await crowi.model('Attachment').deleteMany({});
});

describe('V3: the targets of a current page', () => {
  async function world() {
    const user = await makeUser(crowi);
    const { username } = (await collectionOf('users').findOne({ _id: user._id })) as unknown as { username: string };
    const sourceId = await insertRawPage({ path: '/finish/source' });
    const targetId = await insertRawPage({ path: '/finish/target' });
    const attachmentId = new Types.ObjectId();
    await crowi.model('Attachment').collection.insertOne({ _id: attachmentId, page: targetId });
    const source = pagePlan('page/source', sourceId, '/finish/source');
    const target = pagePlan('page/target', targetId, '/finish/target');
    const plan = planOf({
      pages: [source, target],
      revisions: [
        { ref: 'revision/source', selected: true, revisionId: source.currentRevisionId },
        { ref: 'revision/target', selected: true, revisionId: target.currentRevisionId },
        { ref: 'revision/old', selected: true, revisionId: hexId() },
      ],
      attachments: [{ ref: 'attachment/a', attachmentId: attachmentId.toHexString(), pageId: targetId.toHexString() }],
      people: [
        { ref: 'person/p', step: { kind: 'person.create', userId: user._id.toHexString(), username } },
        { ref: 'person/gone', step: { kind: 'person.map', expected: { userId: hexId(), username: 'gone' } } },
      ],
    });
    const evidence = (overrides: Partial<CurrentImportPageEvidence> = {}): CurrentImportPageEvidence => ({
      page: source,
      currentRevisionId: source.currentRevisionId,
      body: '[target](/finish/target)',
      meta: { toc: [{ level: 1, text: 'Here', anchorId: 'here' }] },
      links: [
        link('link/page', 'page/target'),
        link('link/file', 'attachment/a'),
        link('link/person', 'person/p'),
        link('link/self', 'page/source'),
        link('link/external', null, { classification: 'external', disposition: 'retain-external' }),
        link('link/inert', null, { classification: 'unresolved', disposition: 'inert' }),
        link('link/excluded', 'page/nowhere' as never, { disposition: 'excluded-revision' }),
      ],
      fragments: [
        { link: 'link/page' as never, anchorId: 'elsewhere', targetRevision: 'revision/target' as never },
        { link: 'link/self' as never, anchorId: 'here', targetRevision: 'revision/source' as never },
      ],
      ...overrides,
    });
    return { plan, evidence, sourceId, targetId, attachmentId, user, target };
  }

  it('resolves every kind of target, returns the backlink targets, fetches nothing and writes nothing', async () => {
    const { plan, evidence, targetId } = await world();
    const fetch = jest.spyOn(globalThis, 'fetch');
    const before = await snapshot();
    await expect(checksOf(plan).verifyCurrentPage(evidence())).resolves.toEqual({ kind: 'ok', backlinkTargets: [targetId.toHexString()] });
    expect(await snapshot()).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports a page, person or attachment that is not where the plan put it', async () => {
    const { plan, evidence, targetId, attachmentId, user } = await world();
    const run = () => checksOf(plan).verifyCurrentPage(evidence({ fragments: [] }));
    const missing = (subjectId: string | null) => ({ kind: 'failed', code: 'link-target-missing', subjectId });

    await crowi.model('Attachment').collection.updateOne({ _id: attachmentId }, { $set: { page: new Types.ObjectId() } });
    await expect(run()).resolves.toEqual(missing(attachmentId.toHexString()));
    await collectionOf('users').updateOne({ _id: user._id }, { $set: { username: `renamed-${user._id}` } });
    await expect(run()).resolves.toEqual(missing(user._id.toHexString()));
    await collectionOf('pages').updateOne({ _id: targetId }, { $set: { path: '/finish/moved' } });
    await expect(run()).resolves.toEqual(missing(targetId.toHexString()));
    await collectionOf('pages').deleteOne({ _id: targetId });
    await expect(run()).resolves.toEqual(missing(targetId.toHexString()));
  });

  it('resolves a link whose heading fragment alone was dropped to its page', async () => {
    const { plan, evidence, targetId } = await world();
    const links = [link('link/dropped', 'page/target', { disposition: 'drop-fragment' })];
    await expect(checksOf(plan).verifyCurrentPage(evidence({ links, fragments: [] }))).resolves.toEqual({
      kind: 'ok',
      backlinkTargets: [targetId.toHexString()],
    });
  });

  it.each<[string, LinkPlan]>([
    ['a target the plan does not have', link('link/x', 'page/unknown')],
    ['a dropped fragment on a target the plan does not have', link('link/x', 'page/unknown', { disposition: 'drop-fragment' })],
    ['a rewrite with no target', link('link/x', null)],
    ['a kind of target that is not supported', link('link/x', 'role/r')],
    ['an unknown disposition', link('link/x', 'page/target', { disposition: 'keep-as-marker' as never })],
    ['a retained link that is not external', link('link/x', 'page/target', { disposition: 'retain-external' })],
    ['a person who is not there', link('link/x', 'person/gone')],
  ])('fails for %s', async (_name, broken) => {
    const { plan, evidence } = await world();
    await expect(checksOf(plan).verifyCurrentPage(evidence({ links: [broken], fragments: [] }))).resolves.toMatchObject({ code: 'link-target-missing' });
  });

  it.each([
    ['another revision than the current one', 'link/page', 'here', 'revision/old'],
    ['an unplanned revision', 'link/page', 'here', 'revision/none'],
    ['a heading this page does not have', 'link/self', 'absent', 'revision/source'],
    ['a fragment of no page link', 'link/person', 'here', 'revision/source'],
  ])('fails for a fragment with %s', async (_name, linkRef, anchorId, targetRevision) => {
    const { plan, evidence } = await world();
    const fragments = [{ link: linkRef as never, anchorId, targetRevision: targetRevision as never }];
    await expect(checksOf(plan).verifyCurrentPage(evidence({ fragments }))).resolves.toMatchObject({ code: 'link-target-missing' });
  });

  it('fails when the current revision of the page is not the planned one a self fragment names', async () => {
    const { plan, evidence } = await world();
    await expect(checksOf(plan).verifyCurrentPage(evidence({ currentRevisionId: hexId() }))).resolves.toMatchObject({ code: 'link-target-missing' });
  });

  it('charges the index, answers a failed read with a code, and throws when stopped', async () => {
    const { plan, evidence } = await world();
    const charge = jest.fn();
    const stop = new AbortController();
    const checks = checksOf(plan, { charge, stopSignal: stop.signal });
    expect(charge.mock.calls.length).toBeGreaterThan(0);

    jest.spyOn(crowi.model('Backlink'), 'computeBacklinkTargets').mockRejectedValueOnce(new Error('secret'));
    await expect(checks.verifyCurrentPage(evidence())).resolves.toEqual({ kind: 'failed', code: 'check-unavailable', subjectId: plan.pages[0].pageId });
    stop.abort(new Error('stop requested'));
    await expect(checks.verifyCurrentPage(evidence())).rejects.toThrow('stop requested');
    await expect(checks.verifyBacklinkRows(hexId(), hexId(), [])).rejects.toThrow('stop requested');
  });

  it('matches the backlink rows of a page with its targets, at its revision', async () => {
    const fromPage = new Types.ObjectId();
    const revision = new Types.ObjectId();
    const targets = [new Types.ObjectId(), new Types.ObjectId()];
    const Backlink = crowi.model('Backlink');
    const row = (page: Types.ObjectId, fromRevision = revision) => ({ page, fromPage, fromRevision });
    const checks = checksOf(planOf());
    const run = (expected = targets) =>
      checks.verifyBacklinkRows(
        fromPage.toHexString(),
        revision.toHexString(),
        expected.map((id) => id.toHexString()),
      );
    const mismatch = { kind: 'failed', code: 'backlink-mismatch', subjectId: fromPage.toHexString() };

    await expect(run([])).resolves.toEqual({ kind: 'ok', count: 0 });
    await expect(run()).resolves.toEqual(mismatch);
    await Backlink.collection.insertMany(targets.map((page) => row(page)));
    await expect(run()).resolves.toEqual({ kind: 'ok', count: 2 });
    await expect(run([targets[0]])).resolves.toEqual(mismatch);
    await expect(run([targets[0], new Types.ObjectId()])).resolves.toEqual(mismatch);

    await Backlink.collection.insertOne(row(targets[0]));
    await expect(run([...targets, new Types.ObjectId()])).resolves.toEqual(mismatch);
    await Backlink.deleteMany({});
    await Backlink.collection.insertMany([row(targets[0]), row(targets[1], new Types.ObjectId())]);
    await expect(run()).resolves.toEqual(mismatch);
  });
});

describe('V4: the bytes of an attachment', () => {
  const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const original = Buffer.alloc(50_000, 7);
  let preview: Buffer;

  beforeAll(async () => {
    preview = await sharp({ create: { width: 64, height: 32, channels: 3, background: '#246' } })
      .jpeg()
      .toBuffer();
  });

  /** A stored attachment as the import leaves it: the original, its row and, when resized, its preview. */
  async function stored(
    overrides: {
      entry?: Partial<AttachmentPlan>;
      row?: Record<string, unknown>;
      display?: Record<string, unknown>;
      originalBytes?: Buffer | null;
      previewBytes?: Buffer | null;
    } = {},
  ) {
    const pageId = hexId();
    const attachmentId = hexId();
    const previewKey = `attachment/${pageId}/derivatives/${attachmentId}/display-v1.jpg`;
    const entry = {
      ref: 'attachment/a',
      pageId,
      attachmentId,
      blobKey: `attachment/${pageId}/${attachmentId}`,
      size: original.length,
      sha256: sha256(original),
      effectiveMime: 'image/jpeg',
      ...overrides.entry,
    } as unknown as AttachmentPlan;
    const display = overrides.display ?? { mode: 'resized', filePath: previewKey, format: 'image/jpeg', width: 64, size: preview.length };
    await crowi.model('Attachment').collection.insertOne({
      _id: new Types.ObjectId(attachmentId),
      page: new Types.ObjectId(pageId),
      filePath: entry.blobKey,
      derivatives: { display },
      ...overrides.row,
    });
    const originalBytes = overrides.originalBytes === undefined ? original : overrides.originalBytes;
    const previewBytes = overrides.previewBytes === undefined ? preview : overrides.previewBytes;
    if (originalBytes) writeAt(uploadRoot, entry.blobKey, originalBytes as unknown as string);
    if (previewBytes) writeAt(uploadRoot, previewKey, previewBytes as unknown as string);
    return { entry, previewKey };
  }

  const verify = (entry: AttachmentPlan) => checksOf(planOf({ attachments: [entry] })).verifyBlob(entry);
  const mismatch = (entry: AttachmentPlan) => ({ kind: 'failed', code: 'blob-mismatch', subjectId: entry.attachmentId });

  it('counts the original and the preview it read, and writes nothing', async () => {
    const { entry } = await stored();
    const before = await snapshot();
    const driver = crowi.getPlugins().active.storage!;
    const put = jest.spyOn(driver, 'put');
    const remove = jest.spyOn(driver, 'delete');
    await expect(verify(entry)).resolves.toEqual({ kind: 'ok', count: 2 });
    expect(await snapshot()).toEqual(before);
    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it.each(['passthrough', 'unsupported', 'failed'])('reads the original only for a %s display', async (mode) => {
    const { entry } = await stored({ display: { mode }, previewBytes: null });
    const get = jest.spyOn(crowi.getPlugins().active.storage!, 'get');
    await expect(verify(entry)).resolves.toEqual({ kind: 'ok', count: 1 });
    expect(get.mock.calls).toEqual([[entry.blobKey]]);
  });

  it.each<[string, Parameters<typeof stored>[0]]>([
    ['a missing original', { originalBytes: null }],
    ['a short original', { originalBytes: original.subarray(1) }],
    ['a long original', { originalBytes: Buffer.concat([original, original]) }],
    ['another original of the same size', { originalBytes: Buffer.alloc(original.length, 8) }],
    ['a size over the upload limit', { entry: { size: UPLOAD.maxBytes + 1 } }],
    ['a type the upload rules refuse', { entry: { effectiveMime: 'application/x-unknown' } }],
    ['a type the plan did not allow', { entry: { effectiveMime: 'image/png' } }],
    ['a row of another page', { row: { page: new Types.ObjectId() } }],
    ['a row that serves another key', { row: { filePath: 'attachment/other' } }],
    ['no display record', { display: {} }],
    ['a preview key that is not the planned one', { display: { mode: 'resized', filePath: 'attachment/other', format: 'image/jpeg', width: 64, size: 10 } }],
    ['a key on a display that has no preview', { display: { mode: 'passthrough', filePath: 'attachment/other' } }],
    ['an unknown mode', { display: { mode: 'other' } }],
    ['a missing preview', { previewBytes: null }],
  ])('fails for %s', async (_name, overrides) => {
    const { entry } = await stored(overrides);
    await expect(verify(entry)).resolves.toEqual(mismatch(entry));
  });

  it('fails for a preview whose bytes, size, format or width are not what the row says', async () => {
    const png = await sharp({ create: { width: 64, height: 32, channels: 3, background: '#246' } })
      .png()
      .toBuffer();
    const truncated = preview.subarray(0, preview.length - 40);
    const cases: [Record<string, unknown>, Buffer][] = [
      [{ size: preview.length - 1 }, preview],
      [{ size: preview.length + 1 }, preview],
      [{ size: 0 }, preview],
      [{ size: original.length }, preview],
      [{ width: 63 }, preview],
      [{ size: truncated.length }, truncated],
      [{ size: png.length }, png],
      [{ size: 100 }, Buffer.alloc(100, 1)],
    ];
    for (const [change, bytes] of cases) {
      const pending = await stored({ previewBytes: bytes });
      await crowi.model('Attachment').collection.updateOne(
        { _id: new Types.ObjectId(pending.entry.attachmentId) },
        {
          $set: Object.fromEntries(Object.entries({ size: preview.length, ...change }).map(([key, value]) => [`derivatives.display.${key}`, value])),
        },
      );
      await expect(verify(pending.entry)).resolves.toEqual(mismatch(pending.entry));
    }
  });

  it('fails for a preview wider than a preview can be', async () => {
    const wide = await sharp({ create: { width: 1729, height: 2, channels: 3, background: '#246' } })
      .jpeg()
      .toBuffer();
    const { entry, previewKey } = await stored({ previewBytes: wide });
    await crowi
      .model('Attachment')
      .collection.updateOne(
        { _id: new Types.ObjectId(entry.attachmentId) },
        { $set: { 'derivatives.display': { mode: 'resized', filePath: previewKey, format: 'image/jpeg', width: 1729, size: wide.length } } },
      );
    await expect(verify(entry)).resolves.toEqual(mismatch(entry));
  });

  it('answers a storage failure with check-unavailable', async () => {
    const { entry } = await stored();
    jest.spyOn(crowi.getPlugins().active.storage!, 'get').mockRejectedValueOnce(new Error('secret'));
    await expect(verify(entry)).resolves.toEqual({ kind: 'failed', code: 'check-unavailable', subjectId: entry.attachmentId });
  });

  it('closes the stream when it is stopped in the middle, and when the object is too long', async () => {
    const { entry } = await stored();
    const driver = crowi.getPlugins().active.storage!;
    const stop = new AbortController();
    const hanging = new PassThrough();
    hanging.write(Buffer.alloc(10));
    jest.spyOn(driver, 'get').mockImplementationOnce(async () => {
      setImmediate(() => stop.abort(new Error('stop requested')));
      return hanging;
    });
    await expect(checksOf(planOf(), { stopSignal: stop.signal }).verifyBlob(entry)).rejects.toThrow('stop requested');
    expect(hanging.destroyed).toBe(true);

    const long = new PassThrough();
    long.write(Buffer.alloc(entry.size + 1));
    jest.spyOn(driver, 'get').mockResolvedValueOnce(long);
    await expect(verify(entry)).resolves.toEqual(mismatch(entry));
    expect(long.destroyed).toBe(true);
  });
});
