import { Types } from 'mongoose';
import { PageWriteTargetMissingError } from 'src/models/page';
import { DRIVER_FAILURE_TEXT, failQueriesOf, newDriverFailure } from 'src/test/authorization-fixtures';
import { crowi, Fixture } from 'src/test/setup';
import { commitMaintenancePageRevision, getMaintenanceEffects, type MaintenancePageRevisionResult } from './maintenance-page-write';
import { PAGE_WRITE_COMMANDS, UPDATE_PAGE_EFFECTS } from './page-write-registry';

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

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const revisionIdOf = (page: { revision: unknown }): Types.ObjectId => ((page.revision as { _id?: Types.ObjectId })._id ?? page.revision) as Types.ObjectId;

  async function pageWithTwoRevisions(path: string) {
    const first = await Page.createPage(path, 'body one', actor, {});
    const firstRevision = revisionIdOf(first);
    const second = await Page.updatePage(first, 'body two', actor, {});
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
    const artifact = await Page.createPage('/maintenance-write/artifact', '<html></html>', actor, { contentType: 'artifact' });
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

    // The Page vanishing between the preflight and the write is a skip; any other failure is reported, never swallowed as success.
    const { secondRevision: current, pageId: vanishing } = await pageWithTwoRevisions('/maintenance-write/vanishing');
    updatePage.mockRejectedValueOnce(new PageWriteTargetMissingError());
    expect(
      describeResult(await commitMaintenancePageRevision(crowi, { effects: 'event-emitting', pageId: vanishing, sourceRevisionId: current, newBody: 'y' })),
    ).toBe('skipped:missing-page');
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

    // The Page preflight read.
    const pageFailure = failQueriesOf('Page', newDriverFailure());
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

  it('records the complete head update page effects including yjs purge bookmark read and conditional grant branch and keeps quiet effects as table data', () => {
    const eventEmitting = getMaintenanceEffects('event-emitting');
    // Exactly the effects of the HEAD update-page command, none omitted.
    expect([...eventEmitting.effects].sort()).toEqual(
      [
        'page-update-event',
        'live-doc-invalidation',
        'sequence-allocation',
        'page-yjs-update-purge-by-page',
        'bookmark-count-read',
        'conditional-update-grant',
      ].sort(),
    );
    expect([...eventEmitting.effects]).toEqual([...UPDATE_PAGE_EFFECTS]);
    expect([...eventEmitting.effects].sort()).toEqual([...(PAGE_WRITE_COMMANDS.find((command) => command.id === 'update-page')?.effects ?? [])].sort());
    expect(eventEmitting).toMatchObject({ pageEvents: 'update-page', autoWatch: 'update-page', notification: 'update-page' });

    // The quiet kind is data only: no events, watches or notifications, and the three effects it does have.
    const quiet = getMaintenanceEffects('quiet');
    expect(quiet).toMatchObject({ pageEvents: 0, autoWatch: 0, notification: 0 });
    expect([...quiet.effects].sort()).toEqual(['live-doc-invalidation', 'renderer-cache-eviction', 'sequence-allocation']);
    expect(quiet.effects).not.toContain('page-yjs-update-purge-by-page');
    expect(quiet.effects).not.toContain('conditional-update-grant');

    // A caller cannot ask for fewer effects: the table is read-only.
    expect(() => {
      (eventEmitting as { pageEvents: unknown }).pageEvents = 0;
    }).toThrow(TypeError);
    expect(() => {
      (quiet.effects as string[]).push('page-update-event');
    }).toThrow(TypeError);
    expect(getMaintenanceEffects('event-emitting').pageEvents).toBe('update-page');
  });
});
