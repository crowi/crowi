import { STATUS_DELETED } from 'src/models/page';
import type { RevisionDocument } from 'src/models/revision';
import type { UserDocument } from 'src/models/user';
import { seedStoredArtifactPage } from 'src/test/artifact-fixtures';
import { allocateContentSequence } from 'src/service/page-history/content-sequence';
import { crowi, Fixture } from 'src/test/setup';

import { assessReplaceSafety, replaceUrlInBody, runReplaceUrl } from './replace-url';
import { creationFor } from 'src/test/page-write-helpers';

/**
 * feature-url-replace-admin-cli — bulk in-body URL replacement.
 *
 * Two halves:
 *   1. The pure logic — `replaceUrlInBody` (literal global replace) and
 *      `assessReplaceSafety` (the prefix-collision / footgun guard).
 *   2. The persistence behaviour of `runReplaceUrl` — the load-bearing claim
 *      that a rewrite pushes a new revision and nulls the Yjs snapshot WITHOUT
 *      bumping `updatedAt` / `lastUpdateUser` / `grant` and WITHOUT emitting
 *      `pageEvent` (so watchers are not notified and the acting user is not
 *      auto-watched onto every page).
 */

describe('util/replace-url — replaceUrlInBody (pure)', () => {
  it('returns the input unchanged (by reference) when there is no match', () => {
    const body = 'no old host here';
    const result = replaceUrlInBody(body, 'https://old.example', 'https://new.example');
    expect(result.body).toBe(body);
    expect(result.occurrences).toBe(0);
  });

  it('replaces every literal occurrence and counts them', () => {
    const body = 'a https://old.example/x b https://old.example/y';
    const result = replaceUrlInBody(body, 'https://old.example', 'https://new.example');
    expect(result.body).toBe('a https://new.example/x b https://new.example/y');
    expect(result.occurrences).toBe(2);
  });

  it('handles regex-special characters in from/to literally', () => {
    const body = 'see ![s](https://old.example/files/abc.123?x=1)';
    const result = replaceUrlInBody(body, 'https://old.example', 'https://new.example');
    expect(result.body).toBe('see ![s](https://new.example/files/abc.123?x=1)');
    expect(result.occurrences).toBe(1);
  });

  it('is a no-op when from === to or from is empty', () => {
    expect(replaceUrlInBody('x', 'a', 'a')).toEqual({ body: 'x', occurrences: 0 });
    expect(replaceUrlInBody('x', '', 'a')).toEqual({ body: 'x', occurrences: 0 });
  });

  it('replaces in a single left-to-right pass (no re-scan of inserted text)', () => {
    // `to` contains `from`; a single pass must not loop on the inserted copy.
    const result = replaceUrlInBody('ab', 'a', 'aa');
    expect(result.body).toBe('aab');
    expect(result.occurrences).toBe(1);
  });
});

describe('util/replace-url — assessReplaceSafety (pure)', () => {
  it('errors on empty / identical / too-short from', () => {
    expect(assessReplaceSafety('', 'x').errors).toContain('--from must not be empty.');
    expect(assessReplaceSafety('https://x', 'https://x').errors[0]).toMatch(/identical/);
    expect(assessReplaceSafety('ab', 'cd').errors[0]).toMatch(/too short/);
  });

  it('flags a scheme-less bare host (prefix-collision risk → needs --force)', () => {
    expect(assessReplaceSafety('wiki.example.in', 'wiki.example.net').bareHostFrom).toBe(true);
    expect(assessReplaceSafety('https://wiki.example.in', 'https://wiki.example.net').bareHostFrom).toBe(false);
  });

  it('warns when to contains from (non-idempotent) or args look swapped', () => {
    expect(assessReplaceSafety('https://x.io', 'https://x.io/v2').warnings[0]).toMatch(/re-running/);
    expect(assessReplaceSafety('https://x.io/v2', 'https://x.io').warnings[0]).toMatch(/swap/);
  });
});

describe('util/replace-url — runReplaceUrl (persistence)', () => {
  let Page: ReturnType<typeof crowi.model<'Page'>>;
  let Revision: ReturnType<typeof crowi.model<'Revision'>>;
  let creator: UserDocument;
  let operator: UserDocument;

  const PATH_PREFIX = '/__replace-url';
  const FROM = 'https://old.example';
  const TO = 'https://new.example';

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    const users = (await Fixture.generate('User', [
      { name: 'Replace Creator', username: 'replace-creator', email: 'replace-creator@example.com', admin: true },
      { name: 'Replace Operator', username: 'replace-operator', email: 'replace-operator@example.com', admin: true },
    ])) as UserDocument[];
    creator = users[0];
    operator = users[1];
  });

  beforeEach(async () => {
    const pages = await Page.find({ path: { $regex: `^${PATH_PREFIX}` } })
      .select('_id revision')
      .lean();
    await Revision.deleteMany({ _id: { $in: pages.map((p) => p.revision).filter(Boolean) } });
    await Revision.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
    await Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
  });

  afterAll(async () => {
    await Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
    await Revision.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
    await crowi.model('User').deleteMany({ _id: { $in: [creator._id, operator._id] } });
  });

  describe('W-4 のquiet通知0、author/timestamp維持、live-doc/cache、acceptedのみcleanup', () => {
    it('rewrites quietly: no page event or notification, the author is the operator, timestamps stay, and only an accepted write invalidates the live document and the cache', async () => {
      const created = await Page.createPage(`${PATH_PREFIX}/quiet`, `see ${FROM}/p`, creator, { creation: creationFor(creator) });
      const before = await Page.findById(created._id).lean();
      const events: unknown[] = [];
      const listener = (page: unknown) => events.push(page);
      for (const name of ['update', 'create']) crowi.event('Page').on(name, listener);
      const invalidatePages = jest.fn(async () => undefined);
      const previous = crowi.collabAttachment;
      crowi.collabAttachment = {
        invalidatePages,
        shutdown: async () => undefined,
        writeLive: async () => ({ kind: 'not-live' as const }),
        notifyLiveRead: () => undefined,
      };
      const evictions = crowi.renderer ? jest.spyOn(crowi.renderer.cache, 'invalidatePage') : null;
      const Notification = crowi.model('Notification');
      const notificationsBefore = await Notification.countDocuments({});
      try {
        const summary = await runReplaceUrl(crowi, { from: FROM, to: TO, userEmail: operator.email });
        expect(summary.pagesRewritten).toBe(1);
        expect(events).toEqual([]);
        expect(await Notification.countDocuments({})).toBe(notificationsBefore);
        const after = await Page.findById(created._id).lean();
        expect(after?.updatedAt).toEqual(before?.updatedAt);
        expect(String(after?.lastUpdateUser)).toBe(String(before?.lastUpdateUser));
        const rewritten = await Revision.findById(after?.revision).lean();
        expect(String(rewritten?.author)).toBe(String(operator._id));
        expect(invalidatePages).toHaveBeenCalledTimes(1);
        if (evictions) expect(evictions).toHaveBeenCalledTimes(1);

        // A write that does not land (the Page moves under it) invalidates and evicts nothing.
        invalidatePages.mockClear();
        evictions?.mockClear();
        const second = await Page.createPage(`${PATH_PREFIX}/quiet-lost`, `see ${FROM}/q`, creator, { creation: creationFor(creator) });
        const collection = crowi.model('Page').collection;
        const original = collection.updateOne.bind(collection);
        jest.spyOn(collection, 'updateOne').mockImplementation((async (
          filter: Record<string, unknown>,
          update: { $set?: Record<string, unknown> },
          ...rest: unknown[]
        ) => {
          if (update?.$set && 'revision' in update.$set && String(filter._id) === String(second._id)) {
            await original({ _id: second._id }, { $set: { collabLifecycleVersion: 77 } });
          }
          return (original as (...args: unknown[]) => unknown)(filter, update, ...rest);
        }) as never);
        const lost = await runReplaceUrl(crowi, { from: FROM, to: TO, userEmail: operator.email });
        expect({ rewritten: lost.pagesRewritten, failed: lost.failed }).toEqual({ rewritten: 0, failed: 1 });
        expect(invalidatePages).not.toHaveBeenCalled();
        if (evictions) expect(evictions).not.toHaveBeenCalled();
      } finally {
        for (const name of ['update', 'create']) crowi.event('Page').off(name, listener);
        crowi.collabAttachment = previous;
        jest.restoreAllMocks();
      }
    });
  });

  it('rewrites the body via a NEW revision, keeping the old one revertable', async () => {
    const created = await Page.createPage(`${PATH_PREFIX}/a`, `see ![s](${FROM}/files/id1) and ${FROM}/p`, creator, { creation: creationFor(creator) });
    // Re-read from the DB: createPage's return value carries the revision as a
    // populated document, so read the raw ObjectId ref instead.
    const before = await Page.findById(created._id).select('revision').lean();
    const origRevId = String(before?.revision);

    const summary = await runReplaceUrl(crowi, { from: FROM, to: TO, userEmail: operator.email });
    expect(summary.pagesRewritten).toBe(1);
    expect(summary.occurrences).toBe(2);
    expect(summary.failed).toBe(0);

    const page = await Page.findById(created._id).select('revision contentType').lean();
    expect(String(page?.revision)).not.toBe(origRevId); // new revision pointer
    const newRev = await Revision.findById(page?.revision).exec();
    expect(newRev?.body).toBe(`see ![s](${TO}/files/id1) and ${TO}/p`);
    // RFC-0020 §1 (AC-SC-4) — the new Revision kind and the Page hint are
    // co-written in the SAME save as the pointer.
    expect(newRev?.contentType).toBe('markdown');
    expect(page?.contentType).toBe('markdown');
    // Old revision is immutable and still holds the pre-replace body.
    const oldRev = await Revision.findById(origRevId).exec();
    expect(oldRev?.body).toContain(FROM);
  });

  it('records the acting user as the new revision author but leaves page.lastUpdateUser untouched', async () => {
    const created = await Page.createPage(`${PATH_PREFIX}/author`, `x ${FROM}/y`, creator, { creation: creationFor(creator) });
    const before = await Page.findById(created._id).select('lastUpdateUser').lean();
    expect(String(before?.lastUpdateUser)).toBe(String(creator._id));

    await runReplaceUrl(crowi, { from: FROM, to: TO, userEmail: operator.email });

    const page = await Page.findById(created._id).select('lastUpdateUser revision').lean();
    expect(String(page?.lastUpdateUser)).toBe(String(creator._id)); // unchanged
    const rev = (await Revision.findById(page?.revision).exec()) as RevisionDocument;
    expect(String(rev.author)).toBe(String(operator._id)); // audit trail
  });

  // Phase 2a, AC-5 — the allocator is called explicitly from `quietRewrite`
  // (the only content writer that reaches neither `pushRevision` nor
  // `updatePage`).
  it('assigns the next content sequence to the rewritten revision without touching updatedAt / lastUpdateUser (AC-5)', async () => {
    const created = await Page.createPage(`${PATH_PREFIX}/history-sequence`, `x ${FROM}/y`, creator, { creation: creationFor(creator) });
    const pinnedDate = new Date('2020-01-01T00:00:00.000Z');
    await Page.updateOne({ _id: created._id }, { $set: { updatedAt: pinnedDate } });
    const before = await Page.findById(created._id).select('historySequence lastUpdateUser').lean();
    expect(before?.historySequence).toBe(1); // seeded by createPage's own allocator promotion

    await runReplaceUrl(crowi, { from: FROM, to: TO, userEmail: operator.email });

    const page = await Page.findById(created._id).select('revision historySequence updatedAt lastUpdateUser').lean();
    expect(page?.historySequence).toBe(2);
    expect(page?.updatedAt.getTime()).toBe(pinnedDate.getTime());
    expect(String(page?.lastUpdateUser)).toBe(String(before?.lastUpdateUser));

    const newRev = await Revision.findById(page?.revision).lean();
    expect(newRev?.historySequence).toBe(2);
  });

  it('does not demote a legacy page another path promoted between the read and the save, and sequences the rewrite after it (AC-3)', async () => {
    const created = await Page.createPage(`${PATH_PREFIX}/stale-promotion`, `x ${FROM}/y`, creator, { creation: creationFor(creator) });
    const firstRevisionId = (await Page.findById(created._id).select('revision').lean())?.revision;
    // Legacy shape: neither history field on the page, first Revision unsequenced.
    await Page.collection.updateOne({ _id: created._id }, { $unset: { historyTracking: '', historySequence: '' } });
    await Revision.collection.updateOne({ _id: firstRevisionId }, { $unset: { historySequence: '', historyOperationId: '' } });

    const originalSave = Revision.prototype.save;
    let interrupted = false;
    jest.spyOn(Revision.prototype, 'save').mockImplementation(async function (this: RevisionDocument, ...args: Parameters<typeof originalSave>) {
      if (!interrupted) {
        interrupted = true;
        // quietRewrite already holds its hydrated Page; promote the page behind its back.
        await allocateContentSequence(crowi, created._id, firstRevisionId);
      }
      return originalSave.apply(this, args);
    } as typeof originalSave);

    await runReplaceUrl(crowi, { from: FROM, to: TO, userEmail: operator.email });

    expect(interrupted).toBe(true);
    const raw = await Page.collection.findOne({ _id: created._id });
    expect(raw?.historyTracking?.state).toBe('ready');
    expect(raw?.historySequence).toBe(2);
    const rewritten = await Revision.findById(raw?.revision).lean();
    expect(rewritten?.historySequence).toBe(2);
    expect((await Revision.findById(firstRevisionId).lean())?.historySequence).toBe(1);
  });

  it('does not bump updatedAt or change grant / grantedUsers', async () => {
    const created = await Page.createPage(`${PATH_PREFIX}/quiet`, `x ${FROM}/y`, creator, { creation: creationFor(creator) });
    const pinnedDate = new Date('2020-01-01T00:00:00.000Z');
    await Page.updateOne({ _id: created._id }, { $set: { updatedAt: pinnedDate } });
    const before = await Page.findById(created._id).select('grant grantedUsers').lean();

    await runReplaceUrl(crowi, { from: FROM, to: TO, userEmail: operator.email });

    const page = await Page.findById(created._id).select('updatedAt grant grantedUsers').lean();
    expect(page?.updatedAt.getTime()).toBe(pinnedDate.getTime()); // listing order frozen
    expect(page?.grant).toBe(1); // GRANT_PUBLIC — NOT nulled (unlike updatePage)
    // grant + grantedUsers are left exactly as they were (createPage seeds
    // grantedUsers itself; the point is the rewrite must not touch them).
    expect(page?.grant).toBe(before?.grant);
    expect((page?.grantedUsers ?? []).map(String)).toEqual((before?.grantedUsers ?? []).map(String));
  });

  it('nulls yjsState / yjsCheckpointAt so collab rebuilds from the new body', async () => {
    const created = await Page.createPage(`${PATH_PREFIX}/yjs`, `x ${FROM}/y`, creator, { creation: creationFor(creator) });
    await Page.updateOne({ _id: created._id }, { $set: { yjsState: Buffer.from([1, 2, 3]), yjsCheckpointAt: new Date() } });

    await runReplaceUrl(crowi, { from: FROM, to: TO, userEmail: operator.email });

    const page = await Page.findById(created._id).select('yjsState yjsCheckpointAt').exec();
    expect(page?.yjsState).toBeNull();
    expect(page?.yjsCheckpointAt).toBeNull();
  });

  it('does NOT emit pageEvent("update") (no watcher notification / auto-watch)', async () => {
    await Page.createPage(`${PATH_PREFIX}/silent`, `x ${FROM}/y`, creator, { creation: creationFor(creator) });
    const pageEvent = crowi.event('Page');
    const emitSpy = jest.spyOn(pageEvent, 'emit');
    try {
      await runReplaceUrl(crowi, { from: FROM, to: TO, userEmail: operator.email });
      expect(emitSpy).not.toHaveBeenCalled();
    } finally {
      emitSpy.mockRestore();
    }
  });

  it('dry-run reports matches without writing anything', async () => {
    const created = await Page.createPage(`${PATH_PREFIX}/dry`, `a ${FROM}/x b ${FROM}/y`, creator, { creation: creationFor(creator) });
    const before = await Page.findById(created._id).select('revision').lean();
    const origRevId = String(before?.revision);

    const summary = await runReplaceUrl(crowi, { from: FROM, to: TO, dryRun: true });
    expect(summary.dryRun).toBe(true);
    expect(summary.pagesMatched).toBe(1);
    expect(summary.occurrences).toBe(2);
    expect(summary.pagesRewritten).toBe(0);
    expect(summary.samples[0].path).toBe(`${PATH_PREFIX}/dry`);

    const page = await Page.findById(created._id).select('revision').lean();
    expect(String(page?.revision)).toBe(origRevId); // untouched
  });

  it('excludes trashed pages by default and includes them with includeTrash', async () => {
    await Page.createPage(`${PATH_PREFIX}/live`, `x ${FROM}/y`, creator, { creation: creationFor(creator) });
    const trashed = await Page.createPage(`${PATH_PREFIX}/trashed`, `x ${FROM}/z`, creator, { creation: creationFor(creator) });
    await Page.updateOne({ _id: trashed._id }, { $set: { status: STATUS_DELETED } });

    const def = await runReplaceUrl(crowi, { from: FROM, to: TO, dryRun: true });
    expect(def.pagesMatched).toBe(1);

    const withTrash = await runReplaceUrl(crowi, { from: FROM, to: TO, dryRun: true, includeTrash: true });
    expect(withTrash.pagesMatched).toBe(2);
  });

  it('aborts without writing when the confirm hook declines', async () => {
    const created = await Page.createPage(`${PATH_PREFIX}/declined`, `x ${FROM}/y`, creator, { creation: creationFor(creator) });
    const before = await Page.findById(created._id).select('revision').lean();
    const origRevId = String(before?.revision);

    const summary = await runReplaceUrl(crowi, { from: FROM, to: TO, userEmail: operator.email, confirm: async () => false });
    expect(summary.aborted).toBe(true);
    expect(summary.pagesRewritten).toBe(0);

    const page = await Page.findById(created._id).select('revision').lean();
    expect(String(page?.revision)).toBe(origRevId);
  });

  describe('RFC-0020 §1 — content type discriminator', () => {
    it('AC-SC-12: excludes an artifact Page from dry-run matching, and the Markdown rewrite writes the hint in the same save as the pointer', async () => {
      await seedStoredArtifactPage({ path: `${PATH_PREFIX}/artifact-excluded`, body: `<a href="${FROM}/x">x</a>`, userId: creator._id });
      const markdownCreated = await Page.createPage(`${PATH_PREFIX}/markdown-rewritten`, `x ${FROM}/y`, creator, { creation: creationFor(creator) });

      const dryRun = await runReplaceUrl(crowi, { from: FROM, to: TO, dryRun: true });
      expect(dryRun.pagesMatched).toBe(1);
      expect(dryRun.samples.map((s) => s.path)).not.toContain(`${PATH_PREFIX}/artifact-excluded`);

      const summary = await runReplaceUrl(crowi, { from: FROM, to: TO, userEmail: operator.email });
      expect(summary.pagesRewritten).toBe(1);

      const artifactReloaded = await Page.findOne({ path: `${PATH_PREFIX}/artifact-excluded` }).populate('revision');
      expect(artifactReloaded.contentType).toBe('artifact');
      expect(artifactReloaded.revision.body).toBe(`<a href="${FROM}/x">x</a>`); // untouched

      const markdownReloaded = await Page.findById(markdownCreated._id).lean();
      expect(markdownReloaded?.contentType).toBe('markdown');
      const newRev = await Revision.findById(markdownReloaded?.revision).exec();
      expect(newRev?.body).toBe(`x ${TO}/y`);
    });

    it('AC-SC-12: a quiet re-read that finds the Page turned artifact since the scan is a no-op', async () => {
      const created = await Page.createPage(`${PATH_PREFIX}/turned-artifact`, `x ${FROM}/y`, creator, { creation: creationFor(creator) });
      const before = await Page.findById(created._id).select('revision').lean();
      const origRevId = String(before?.revision);

      const dryRun = await runReplaceUrl(crowi, { from: FROM, to: TO, dryRun: true });
      expect(dryRun.pagesMatched).toBe(1);

      // Confirm-gate lets us flip the Page's kind between the scan and the
      // quiet re-read `quietRewrite` performs right before touching the body.
      const summary = await runReplaceUrl(crowi, {
        from: FROM,
        to: TO,
        userEmail: operator.email,
        confirm: async () => {
          // The kind a write honors is the base Revision's, read by the base pointer; the Page field is only its hint.
          await Page.updateOne({ _id: created._id }, { $set: { contentType: 'artifact' } });
          await crowi.model('Revision').updateOne({ _id: before?.revision }, { $set: { contentType: 'artifact' } });
          return true;
        },
      });
      expect(summary.pagesRewritten).toBe(0);

      const page = await Page.findById(created._id).select('revision').lean();
      expect(String(page?.revision)).toBe(origRevId);
    });

    it('AC-07: the current Revision, not the Page hint, decides — an artifact Revision under a markdown/missing hint is excluded from scan and never rewritten', async () => {
      await seedStoredArtifactPage({
        path: `${PATH_PREFIX}/hint-markdown`,
        body: `<a href="${FROM}/h">h</a>`,
        userId: creator._id,
        pageContentType: 'markdown',
      });
      await seedStoredArtifactPage({ path: `${PATH_PREFIX}/hint-missing`, body: `<a href="${FROM}/m">m</a>`, userId: creator._id, pageContentType: null });

      const dryRun = await runReplaceUrl(crowi, { from: FROM, to: TO, dryRun: true });
      expect(dryRun.pagesMatched).toBe(0);

      const summary = await runReplaceUrl(crowi, { from: FROM, to: TO, userEmail: operator.email });
      expect(summary.pagesRewritten).toBe(0);
      for (const name of ['hint-markdown', 'hint-missing']) {
        const page = await Page.findOne({ path: `${PATH_PREFIX}/${name}` }).populate('revision');
        expect(page.revision.body).toContain(FROM);
        expect(await Revision.countDocuments({ page: page._id })).toBe(1);
      }
    });

    it('AC-07: a Page whose current Revision turns artifact after the scan (hint unchanged) is a no-op, and the Markdown write declares markdown', async () => {
      const created = await Page.createPage(`${PATH_PREFIX}/revision-turned-artifact`, `x ${FROM}/y`, creator, { creation: creationFor(creator) });
      const original = await Page.findById(created._id).select('revision').lean();

      const summary = await runReplaceUrl(crowi, {
        from: FROM,
        to: TO,
        userEmail: operator.email,
        confirm: async () => {
          await Revision.collection.updateOne({ _id: original?.revision }, { $set: { contentType: 'artifact' } });
          return true;
        },
      });
      expect(summary.pagesRewritten).toBe(0);
      expect(String((await Page.findById(created._id).select('revision').lean())?.revision)).toBe(String(original?.revision));

      const prepareSpy = jest.spyOn(Revision, 'prepareRevision');
      try {
        await Page.createPage(`${PATH_PREFIX}/declares-markdown`, `x ${FROM}/z`, creator, { creation: creationFor(creator) });
        prepareSpy.mockClear();
        await runReplaceUrl(crowi, { from: FROM, to: TO, userEmail: operator.email });
        const calls = prepareSpy.mock.calls.filter((c) => (c[1] as string).includes(TO));
        expect(calls.length).toBeGreaterThan(0);
        for (const call of calls) expect(call[3]).toMatchObject({ contentType: 'markdown' });
      } finally {
        prepareSpy.mockRestore();
      }
    });
  });
});
