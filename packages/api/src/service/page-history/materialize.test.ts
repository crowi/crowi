import { Types } from 'mongoose';
import * as shape from 'src/service/page-history/pending-entry-shape';
import { expectRedactedOperationalError, failQueriesOf, newDriverFailure } from 'src/test/authorization-fixtures';
import { crowi, Fixture } from 'src/test/setup';
import { materializePendingEntry } from './materialize';
import { classifyPendingEventIdentity, PageHistoryOutboxMalformedError } from './pending-entry-shape';
import { creationFor, updatePageForTest } from 'src/test/page-write-helpers';

/**
 * The outbox drain's handling of `page_event` entries whose staged copy cannot be trusted: which Page
 * owns the event is decided from the primary before the staged copy is read at all, and every
 * inconsistency ends as the one sanitized malformed error, never as a raw driver failure and never as
 * a history event written under the wrong Page.
 */
describe('materializePendingEntry — pending event identity', () => {
  let Page;
  let Revision;
  let PageHistoryEvent;
  let user;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    PageHistoryEvent = crowi.model('PageHistoryEvent');
    await PageHistoryEvent.syncIndexes();
    const [testUser] = await Fixture.generate('User', [
      { name: 'Materialize Tester', username: 'materialize-tester', email: 'materialize-tester@example.com' },
    ]);
    user = testUser;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const pageEvent = (pageId: Types.ObjectId, path: string, over: Record<string, unknown> = {}) => ({
    _id: new Types.ObjectId(),
    page: pageId,
    sequence: 1,
    kind: 'page_created',
    actor: user._id,
    occurredAt: new Date(),
    operationId: `op-${new Types.ObjectId().toHexString()}`,
    source: 'web',
    payload: { path, grant: Page.GRANT_PUBLIC, status: 'published' },
    ...over,
  });

  async function stage(pageId: Types.ObjectId, event: Record<string, unknown>) {
    const entry = { entryId: new Types.ObjectId(), type: 'page_event', event };
    const result = await Page.updateOne({ _id: pageId, pendingHistoryEntry: null }, { $set: { pendingHistoryEntry: entry } });
    expect(result.modifiedCount).toBe(1);
    return entry;
  }

  const clearOutbox = (pageId: Types.ObjectId) => Page.updateOne({ _id: pageId }, { $unset: { pendingHistoryEntry: '' } });

  it('lets content save and drain proceed when a durable event staged copy event page changes to another valid object id later', async () => {
    const page = await Page.createPage('/materialize/durable-staged-copy', 'v1', user, { creation: creationFor(user) });
    const event = pageEvent(page._id, page.path);
    // The event was materialized under this Page and the drain crashed before clearing the slot.
    await PageHistoryEvent.create(event);
    await stage(page._id, event);
    // Afterwards the staged copy is corrupted: it now names another (valid) Page.
    await Page.collection.updateOne({ _id: page._id }, { $set: { 'pendingHistoryEntry.event.page': new Types.ObjectId() } });

    // A content save is not blocked: the event is durable under this Page, so the staged copy no longer matters.
    const before = await Revision.countDocuments({ page: page._id });
    const loaded = await Page.findById(page._id);
    await expect(updatePageForTest(loaded, 'v2', user, {})).resolves.toBeDefined();
    expect(await Revision.countDocuments({ page: page._id })).toBe(before + 1);

    // The drain converges without writing a second event and without touching the durable one.
    await materializePendingEntry(crowi, page._id);
    expect(await PageHistoryEvent.countDocuments({ _id: event._id })).toBe(1);
    expect(String((await PageHistoryEvent.findById(event._id).lean()).page)).toBe(String(page._id));
    expect((await Page.findById(page._id)).pendingHistoryEntry).toBeUndefined();
  });

  it('writes no history event under any Page when the identity is absent and the staged event page is foreign in a real database', async () => {
    const owner = await Page.createPage('/materialize/foreign-owner', 'v1', user, { creation: creationFor(user) });
    const foreign = await Page.createPage('/materialize/foreign-named', 'v1', user, { creation: creationFor(user) });
    const event = pageEvent(foreign._id, foreign.path);
    await stage(owner._id, event);

    const before = await PageHistoryEvent.countDocuments({});
    await expect(materializePendingEntry(crowi, owner._id)).rejects.toThrow(PageHistoryOutboxMalformedError);
    // Neither Page has the event, and nothing was written anywhere.
    expect(await PageHistoryEvent.countDocuments({ _id: event._id })).toBe(0);
    expect(await PageHistoryEvent.countDocuments({ operationId: event.operationId })).toBe(0);
    expect(await PageHistoryEvent.countDocuments({})).toBe(before);
    // The slot is left occupied for the operator.
    expect((await Page.findById(owner._id)).pendingHistoryEntry).toBeDefined();

    // The content writer refuses the same entry before it saves a Revision.
    const revisions = await Revision.countDocuments({ page: owner._id });
    const loaded = await Page.findById(owner._id);
    await expect(updatePageForTest(loaded, 'v2', user, {})).rejects.toThrow(PageHistoryOutboxMalformedError);
    expect(await Revision.countDocuments({ page: owner._id })).toBe(revisions);
    await clearOutbox(owner._id);
  });

  it('maps an E11000 after the primary identity classification to the malformed recovery report instead of a raw driver throw', async () => {
    const page = await Page.createPage('/materialize/duplicate-key', 'v1', user, { creation: creationFor(user) });
    const secretOperation = 'op-secret-duplicate-key-value';
    const event = pageEvent(page._id, page.path, { operationId: secretOperation });
    await stage(page._id, event);

    // The classification says "absent"; then the write collides, as a concurrent materialization of a different event would.
    const classify = jest.spyOn(shape, 'classifyPendingEventIdentity');
    const collision = Object.assign(
      new Error(`E11000 duplicate key error collection: pagehistoryevents index: page_1_operationId_1_kind_1 dup key: { operationId: "${secretOperation}" }`),
      { code: 11000 },
    );
    jest.spyOn(PageHistoryEvent, 'updateOne').mockImplementation((() => ({ exec: () => Promise.reject(collision) })) as never);

    const failure = await materializePendingEntry(crowi, page._id).catch((err: unknown) => err);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(failure).toBeInstanceOf(PageHistoryOutboxMalformedError);
    expect((failure as Error).message).toBe('page history outbox entry is malformed');
    expect(`${(failure as Error).message} ${JSON.stringify(failure)}`).not.toContain(secretOperation);
    expect((failure as { cause?: unknown }).cause).toBeUndefined();
    // The slot stays occupied and nothing was written.
    expect((await Page.findById(page._id)).pendingHistoryEntry).toBeDefined();
    jest.restoreAllMocks();
    expect(await PageHistoryEvent.countDocuments({ _id: event._id })).toBe(0);
    await clearOutbox(page._id);
  });

  it('rejects a non object id event id as malformed without calling the identity classifier and maps classifier cast errors to the same path', async () => {
    const page = await Page.createPage('/materialize/non-object-id', 'v1', user, { creation: creationFor(user) });
    // Written with the driver: Mongoose would refuse to cast it.
    await Page.collection.updateOne(
      { _id: page._id },
      {
        $set: {
          pendingHistoryEntry: { entryId: new Types.ObjectId(), type: 'page_event', event: { ...pageEvent(page._id, page.path), _id: 'not-an-object-id' } },
        },
      },
    );
    const classify = jest.spyOn(shape, 'classifyPendingEventIdentity');
    const find = jest.spyOn(PageHistoryEvent, 'findOne');

    // The drain: the shape check fails first, so the identity lookup never runs.
    await expect(materializePendingEntry(crowi, page._id)).rejects.toThrow(PageHistoryOutboxMalformedError);
    // The content writer: refused before any Revision is saved.
    const revisions = await Revision.countDocuments({ page: page._id });
    const loaded = await Page.findById(page._id);
    await expect(updatePageForTest(loaded, 'v2', user, {})).rejects.toThrow(PageHistoryOutboxMalformedError);
    expect(await Revision.countDocuments({ page: page._id })).toBe(revisions);
    expect(classify).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
    jest.restoreAllMocks();
    await clearOutbox(page._id);

    // A cast error out of the identity lookup itself is classified as malformed, and the drain treats it like any other malformed entry.
    const castError = Object.assign(new Error('Cast to ObjectId failed for value "zzz" (type string) at path "_id" for model "PageHistoryEvent"'), {
      name: 'CastError',
    });
    jest
      .spyOn(PageHistoryEvent, 'findOne')
      .mockImplementationOnce((() => ({ read: () => ({ lean: () => ({ exec: () => Promise.reject(castError) }) }) })) as never);
    expect(await classifyPendingEventIdentity(crowi, page._id, { event: { _id: 'zzz' } })).toBe('malformed');
    jest.restoreAllMocks();

    const second = await Page.createPage('/materialize/cast-error-drain', 'v1', user, { creation: creationFor(user) });
    await stage(second._id, pageEvent(second._id, second.path));
    jest.spyOn(shape, 'classifyPendingEventIdentity').mockResolvedValue('malformed');
    await expect(materializePendingEntry(crowi, second._id)).rejects.toThrow(PageHistoryOutboxMalformedError);
    jest.restoreAllMocks();
    await clearOutbox(second._id);
  });
  it('maps a driver failure of the identity lookup to the redacted operational error on the drain and on the content writer, and never to malformed', async () => {
    const page = await Page.createPage('/materialize/driver-failure', 'v1', user, { creation: creationFor(user) });
    await stage(page._id, pageEvent(page._id, page.path));
    const injected = newDriverFailure();
    const failing = failQueriesOf('PageHistoryEvent', injected);

    expectRedactedOperationalError(
      await classifyPendingEventIdentity(crowi, page._id, { event: { _id: new Types.ObjectId() } }).catch((err: unknown) => err),
      injected,
    );
    expectRedactedOperationalError(await materializePendingEntry(crowi, page._id).catch((err: unknown) => err), injected);
    const revisions = await Revision.countDocuments({ page: page._id });
    const loaded = await Page.findById(page._id);
    expectRedactedOperationalError(await updatePageForTest(loaded, 'v2', user, {}).catch((err: unknown) => err), injected);
    failing.restore();

    // Nothing was saved for the failed write, and the staged entry is still there for a retry.
    expect(await Revision.countDocuments({ page: page._id })).toBe(revisions);
    expect((await Page.findById(page._id))?.pendingHistoryEntry).toBeTruthy();
    await clearOutbox(page._id);
  });
});
