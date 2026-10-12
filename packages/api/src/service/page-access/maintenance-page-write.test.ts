import { Types } from 'mongoose';
import { DRIVER_FAILURE_TEXT, failNativeCalls, failQueriesOf, newDriverFailure } from 'src/test/authorization-fixtures';
import { ProtectedPageWriteConflictError } from './protected-page-write';
import { crowi, Fixture } from 'src/test/setup';
import { commitMaintenancePageRevision, getMaintenanceEffects, type MaintenancePageRevisionResult } from './maintenance-page-write';
import { PAGE_WRITE_COMMANDS, UPDATE_PAGE_EFFECTS } from './page-write-registry';
import mongoose from 'mongoose';
import { creationFor, enableArmsForTest, resetArmsForTest, updatePageForTest } from 'src/test/page-write-helpers';

/** Every result kind must be handled: adding one without updating this switch fails to compile. */
function describeResult(result: MaintenancePageRevisionResult): string {
  switch (result.kind) {
    case 'committed':
      return 'committed';
    case 'skipped':
      return `skipped:${result.reason}`;
    case 'conflict':
      return `conflict:${result.reason}`;
    case 'recovery-required':
      return `recovery-required:${result.code}`;
    default: {
      const exhaustive: never = result;
      return exhaustive;
    }
  }
}

describe('maintenance Page revision write', () => {
  let Page: ReturnType<typeof crowi.model<'Page'>>;
  let Revision: ReturnType<typeof crowi.model<'Revision'>>;
  let actor: { _id: Types.ObjectId };

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    const [user] = await Fixture.generate('User', [{ name: 'Maintenance Writer', username: 'maintenance-writer', email: 'maintenance-writer@example.com' }]);
    actor = user as { _id: Types.ObjectId };
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await resetArmsForTest();
  });

  const revisionIdOf = (page: { revision: unknown }): Types.ObjectId => ((page.revision as { _id?: Types.ObjectId })._id ?? page.revision) as Types.ObjectId;

  async function pageWithTwoRevisions(path: string) {
    const first = await Page.createPage(path, 'body one', actor, { creation: creationFor(actor) });
    const firstRevision = revisionIdOf(first);
    const second = await updatePageForTest(first, 'body two', actor, {});
    return { firstRevision, secondRevision: revisionIdOf(second), pageId: first._id as Types.ObjectId };
  }

  it('rejects a stale source revision in the primary preflight before candidate creation and delegates a matching source to Page.updatePage', async () => {
    const { firstRevision, secondRevision, pageId } = await pageWithTwoRevisions('/maintenance-write/stale');
    const before = await Revision.countDocuments({ page: pageId });
    const updatePage = jest.spyOn(Page, 'updatePage');
    const prepare = jest.spyOn(Revision, 'prepareRevision');

    // The body was derived from the first revision, but the Page has moved on to the second.
    const stale = await commitMaintenancePageRevision(crowi, {
      effects: 'event-emitting',
      pageId,
      sourceRevisionId: firstRevision,
      newBody: 'rewritten from one',
      actorId: actor._id,
    });
    expect(stale).toEqual({ kind: 'conflict', reason: 'source-revision-changed', retryable: true });
    expect(describeResult(stale)).toBe('conflict:source-revision-changed');
    // No candidate was built and nothing was written.
    expect(prepare).not.toHaveBeenCalled();
    expect(updatePage).not.toHaveBeenCalled();
    expect(await Revision.countDocuments({ page: pageId })).toBe(before);

    // A matching source is handed to Page.updatePage with the timestamps preserved.
    const pageBefore = await Page.findById(pageId).lean();
    const committed = await commitMaintenancePageRevision(crowi, {
      effects: 'event-emitting',
      pageId,
      sourceRevisionId: secondRevision,
      newBody: 'rewritten from two',
      sourceBody: 'body two',
      actorId: actor._id,
    });
    expect(committed.kind).toBe('committed');
    expect(updatePage).toHaveBeenCalledTimes(1);
    expect(updatePage.mock.calls[0][1]).toBe('rewritten from two');
    expect(updatePage.mock.calls[0][3]).toEqual({ preserveTimestamps: true });
    expect(await Revision.countDocuments({ page: pageId })).toBe(before + 1);
    const pageAfter = await Page.findById(pageId).lean();
    expect(String(pageAfter?.revision)).not.toBe(String(secondRevision));
    expect(pageAfter?.updatedAt).toEqual(pageBefore?.updatedAt);
    expect(committed.kind === 'committed' && String(committed.revisionId)).toBe(String(pageAfter?.revision));

    // The other outcomes, one each, through the same exhaustive switch.
    expect(
      describeResult(
        await commitMaintenancePageRevision(crowi, { effects: 'event-emitting', pageId: new Types.ObjectId(), sourceRevisionId: secondRevision, newBody: 'x' }),
      ),
    ).toBe('skipped:missing-page');
    expect(
      describeResult(
        await commitMaintenancePageRevision(crowi, {
          effects: 'event-emitting',
          pageId,
          sourceRevisionId: revisionIdOf(pageAfter as { revision: unknown }),
          newBody: 'same',
          sourceBody: 'same',
        }),
      ),
    ).toBe('skipped:no-change');
    const artifact = await Page.createPage('/maintenance-write/artifact', '<html></html>', actor, {
      creation: creationFor(actor),
      contentType: 'artifact',
      artifactPreWrite: { ok: true, body: '<html></html>' },
    });
    expect(
      describeResult(
        await commitMaintenancePageRevision(crowi, {
          effects: 'event-emitting',
          pageId: artifact._id,
          sourceRevisionId: revisionIdOf(artifact),
          newBody: '<p>x</p>',
        }),
      ),
    ).toBe('skipped:unsupported-content-type');

    // The Page moving or vanishing between the preflight and the write is a retryable conflict; any other failure is reported, never swallowed as success.
    const { secondRevision: current, pageId: vanishing } = await pageWithTwoRevisions('/maintenance-write/vanishing');
    updatePage.mockRejectedValueOnce(new ProtectedPageWriteConflictError({ code: 'page-write-conflict' }));
    expect(
      describeResult(await commitMaintenancePageRevision(crowi, { effects: 'event-emitting', pageId: vanishing, sourceRevisionId: current, newBody: 'y' })),
    ).toBe('conflict:page-version-changed');
    updatePage.mockRejectedValueOnce(new Error('boom /path 0123456789abcdef01234567'));
    const failed = await commitMaintenancePageRevision(crowi, { effects: 'event-emitting', pageId: vanishing, sourceRevisionId: current, newBody: 'z' });
    expect(failed).toEqual({ kind: 'recovery-required', code: 'update-failed' });
    expect(JSON.stringify(failed)).not.toMatch(/boom|path|0123456789abcdef/);
  });

  it('reports a driver failure of the Page preflight read or the acting User read as a closed recovery result without a driver message and writes nothing', async () => {
    const { secondRevision, pageId } = await pageWithTwoRevisions('/maintenance-write/read-failure');
    const before = await Revision.countDocuments({ page: pageId });
    const updatePage = jest.spyOn(Page, 'updatePage');
    const input = {
      effects: 'event-emitting' as const,
      pageId,
      sourceRevisionId: secondRevision,
      newBody: 'rewritten after a read failure',
      actorId: actor._id,
    };
    const expectNoDriverText = (value: unknown) =>
      expect(JSON.stringify(value)).not.toMatch(new RegExp(`${DRIVER_FAILURE_TEXT.slice(0, 20)}|crowi_test|MongoServerError|0123456789abcdef`));

    // The Page preflight read (the raw primary read the maintenance base is minted from).
    const pageFailure = failNativeCalls('pages', 'findOne', newDriverFailure());
    const pageResult = await commitMaintenancePageRevision(crowi, input).catch((err: unknown) => err);
    pageFailure.restore();
    expect(pageResult).toEqual({ kind: 'recovery-required', code: 'page-read-failed' });
    expectNoDriverText(pageResult);

    // The acting User read: the Page read succeeds, then the User read fails before the write.
    const userFailure = failQueriesOf('User', newDriverFailure());
    const userResult = await commitMaintenancePageRevision(crowi, input).catch((err: unknown) => err);
    userFailure.restore();
    expect(userResult).toEqual({ kind: 'recovery-required', code: 'user-read-failed' });
    expectNoDriverText(userResult);

    // Neither failure reached the write: no Revision, no updatePage, and the Page still points at the revision it had.
    expect(updatePage).not.toHaveBeenCalled();
    expect(await Revision.countDocuments({ page: pageId })).toBe(before);
    expect(String(revisionIdOf((await Page.findById(pageId).lean()) as { revision: unknown }))).toBe(String(secondRevision));

    // The same call succeeds once the reads work again: the failures were not turned into a stale conflict or a skip.
    const committed = await commitMaintenancePageRevision(crowi, input);
    expect(committed.kind).toBe('committed');
  });

  it('records the complete update page effects including the bounded lineage cleanup and bookmark read and keeps quiet effects as table data', () => {
    const eventEmitting = getMaintenanceEffects('event-emitting');
    // Exactly the effects of the HEAD update-page command, none omitted.
    expect([...eventEmitting.effects].sort()).toEqual(
      ['page-update-event', 'live-doc-invalidation', 'sequence-allocation', 'page-yjs-update-lineage-cleanup', 'bookmark-count-read'].sort(),
    );
    expect([...eventEmitting.effects]).toEqual([...UPDATE_PAGE_EFFECTS]);
    expect([...eventEmitting.effects].sort()).toEqual([...(PAGE_WRITE_COMMANDS.find((command) => command.id === 'update-page')?.effects ?? [])].sort());
    expect(eventEmitting).toMatchObject({ pageEvents: 'update-page', autoWatch: 'update-page', notification: 'update-page' });

    // The quiet kind is data only: no events, watches or notifications, and the three effects it does have.
    const quiet = getMaintenanceEffects('quiet');
    expect(quiet).toMatchObject({ pageEvents: 0, autoWatch: 0, notification: 0 });
    expect([...quiet.effects].sort()).toEqual(['live-doc-invalidation', 'renderer-cache-eviction', 'sequence-allocation']);
    expect(quiet.effects).not.toContain('page-yjs-update-lineage-cleanup');

    // A caller cannot ask for fewer effects: the table is read-only.
    expect(() => {
      (eventEmitting as { pageEvents: unknown }).pageEvents = 0;
    }).toThrow(TypeError);
    expect(() => {
      (quiet.effects as string[]).push('page-update-event');
    }).toThrow(TypeError);
    expect(getMaintenanceEffects('event-emitting').pageEvents).toBe('update-page');
  });

  describe('W-4 のevent/quiet union、全 arm=false/trueのsourceRevisionId conflictでcandidate/Page writeゼロ、author/timestamps、effect回数と結果不明', () => {
    it('runs both variants with either arm setting: a stale source writes nothing, both keep author and timestamps with their own effect counts, and a lost answer is indeterminate', async () => {
      const contentSequence = await import('src/service/page-history/content-sequence');
      const evaluator = await import('src/service/page-authorization-evaluator');
      const pages = () => mongoose.connection.collection('pages');
      for (const staging of [false, true]) {
        if (staging) await enableArmsForTest('revision-staging');
        const { firstRevision, secondRevision, pageId } = await pageWithTwoRevisions(`/maintenance-write/w4-${staging}`);
        const rowBefore = await pages().findOne({ _id: pageId });
        const revisions = await Revision.countDocuments({ page: pageId });

        // A stale source: no candidate, no Page write.
        expect(
          describeResult(
            await commitMaintenancePageRevision(crowi, {
              effects: 'event-emitting',
              pageId,
              sourceRevisionId: firstRevision,
              newBody: 'stale',
              actorId: actor._id,
            }),
          ),
        ).toBe('conflict:source-revision-changed');
        expect(await Revision.countDocuments({ page: pageId })).toBe(revisions);
        expect(String((await pages().findOne({ _id: pageId }))?.revision)).toBe(String(secondRevision));

        const updates: unknown[] = [];
        const listener = (page: unknown) => updates.push(page);
        crowi.event('Page').on('update', listener);
        const invalidatePages = jest.fn(async () => undefined);
        const previous = crowi.collabAttachment;
        crowi.collabAttachment = { invalidatePages, shutdown: async () => undefined };
        const allocations = jest.spyOn(contentSequence, 'allocateContentSequence');
        try {
          // Event-emitting: the update-page effects once, the author is the actor, timestamps kept.
          const event = await commitMaintenancePageRevision(crowi, {
            effects: 'event-emitting',
            pageId,
            sourceRevisionId: secondRevision,
            newBody: 'event body',
            actorId: actor._id,
          });
          expect(event.kind).toBe('committed');
          expect(updates).toHaveLength(1);
          expect(allocations).toHaveBeenCalledTimes(1);
          // Quiet: no page event, one sequence allocation, one live-document invalidation.
          const quiet = await commitMaintenancePageRevision(crowi, {
            effects: 'quiet',
            pageId,
            deriveCurrentBody: (body) => `${body} (quiet)`,
            actorId: actor._id,
          });
          expect(quiet.kind).toBe('committed');
          expect(updates).toHaveLength(1);
          expect(allocations).toHaveBeenCalledTimes(2);
          expect(invalidatePages.mock.calls.length).toBeGreaterThanOrEqual(2);
          const rowAfter = await pages().findOne({ _id: pageId });
          expect(rowAfter?.updatedAt).toEqual(rowBefore?.updatedAt);
          expect(String(rowAfter?.lastUpdateUser)).toBe(String(rowBefore?.lastUpdateUser));
          const latest = await Revision.findById(rowAfter?.revision).lean();
          expect(latest?.body).toBe('event body (quiet)');
          expect(String(latest?.author)).toBe(String(actor._id));
          expect(Object.hasOwn(latest ?? {}, 'authorizationStage')).toBe(false);
        } finally {
          crowi.event('Page').off('update', listener);
          crowi.collabAttachment = previous;
          jest.restoreAllMocks();
        }

        // The write loses its answer and the primary cannot be read back: the result is indeterminate, never success.
        let attempted = false;
        const collection = mongoose.model('Page').collection;
        const original = collection.updateOne.bind(collection);
        jest.spyOn(collection, 'updateOne').mockImplementation((async (filter: unknown, update: { $set?: Record<string, unknown> }, ...rest: unknown[]) => {
          if (update?.$set && 'revision' in update.$set) {
            attempted = true;
            throw new Error('lost');
          }
          return (original as (...args: unknown[]) => unknown)(filter, update, ...rest);
        }) as never);
        const realLoad = evaluator.loadRawPageVersionEvidence;
        jest.spyOn(evaluator, 'loadRawPageVersionEvidence').mockImplementation(async (c, id) => {
          if (attempted) throw new Error('unreadable');
          return realLoad(c, id);
        });
        const unknown = await commitMaintenancePageRevision(crowi, { effects: 'quiet', pageId, deriveCurrentBody: (body) => `${body}!`, actorId: actor._id });
        jest.restoreAllMocks();
        expect(unknown).toEqual({ kind: 'recovery-required', code: 'write-indeterminate' });
        await resetArmsForTest();
      }
    });

    it('refuses both variants on a Page whose history outbox holds an entry that can never finish, before any Revision exists, with either arm setting', async () => {
      const pages = () => mongoose.connection.collection('pages');
      for (const staging of [false, true]) {
        if (staging) await enableArmsForTest('revision-staging');
        const { secondRevision, pageId } = await pageWithTwoRevisions(`/maintenance-write/w4-outbox-${staging}`);
        // A page_event entry whose event id is not an id: it can neither be materialized nor written over.
        await pages().updateOne(
          { _id: pageId },
          { $set: { pendingHistoryEntry: { type: 'page_event', entryId: 'broken', event: { _id: 'not-an-id', page: pageId } } } },
        );
        const revisions = await Revision.countDocuments({ page: pageId });
        const prepare = jest.spyOn(Revision, 'prepareRevision');

        const quiet = await commitMaintenancePageRevision(crowi, {
          effects: 'quiet',
          pageId,
          deriveCurrentBody: (body) => `${body} (quiet)`,
          actorId: actor._id,
        });
        expect(quiet).toEqual({ kind: 'recovery-required', code: 'history-outbox-blocked' });
        expect(prepare).not.toHaveBeenCalled();
        const event = await commitMaintenancePageRevision(crowi, {
          effects: 'event-emitting',
          pageId,
          sourceRevisionId: secondRevision,
          newBody: 'event body',
          actorId: actor._id,
        });
        expect(event).toEqual({ kind: 'recovery-required', code: 'history-outbox-blocked' });

        // No candidate was saved and the Page still points at the revision it had.
        expect(await Revision.countDocuments({ page: pageId })).toBe(revisions);
        expect(String((await pages().findOne({ _id: pageId }))?.revision)).toBe(String(secondRevision));
        jest.restoreAllMocks();
        await resetArmsForTest();
      }
    });
  });
});
