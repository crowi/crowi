import { Types } from 'mongoose';
import { STATUS_PUBLISHED, STATUS_RENAMING } from 'src/models/page';
import { deletePageRowAfterPrepareRevision } from 'src/test/authorization-fixtures';
import { crowi, Fixture } from 'src/test/setup';
import * as searchIndex from 'src/util/page-search-index';
import * as contentSequenceModule from '../content-sequence';
import { renamePageCommand, resumeRenameCommand } from './rename';
import { pushRevisionForTest } from 'src/test/page-write-helpers';

/**
 * RFC-0021 Phase 2c-2a — the rename command (AC-1..AC-7, AC-12, AC-13).
 *
 * The HTTP-level acceptance criteria (idempotency keys, replay, status codes)
 * are covered against the handler; what this file pins is the command's own
 * behaviour on top of the shared runner.
 */
describe('service/page-history/commands/rename (RFC-0021 Phase 2c-2a)', () => {
  let Page;
  let Revision;
  let PageHistoryEvent;
  let user;
  let opSeq = 0;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    PageHistoryEvent = crowi.model('PageHistoryEvent');

    const [testUser] = await Fixture.generate('User', [{ name: 'Rename Tester', username: 'rename-tester', email: 'rename-tester@example.com' }]);
    user = testUser;
  });

  const nextOperationId = () => `rename-op-${opSeq++}`;

  async function createReadyPage(path: string) {
    const page = await Page.create({
      path,
      creator: user._id,
      lastUpdateUser: user._id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      redirectTo: null,
      grant: Page.GRANT_PUBLIC,
      status: STATUS_PUBLISHED,
      grantedUsers: [user._id],
    });
    const revision = await Revision.prepareRevision(page, 'body', user, { format: 'markdown' });
    await pushRevisionForTest(page, revision, user);
    return Page.findById(page._id);
  }

  /** A page that never had a content save, so the history allocator never promoted it (AC-6). */
  async function createUntrackedPage(path: string) {
    return Page.create({
      path,
      creator: user._id,
      lastUpdateUser: user._id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      redirectTo: null,
      grant: Page.GRANT_PUBLIC,
      status: STATUS_PUBLISHED,
      grantedUsers: [user._id],
    });
  }

  /**
   * An untracked page that DOES carry a revision pointer, built via raw
   * writes so the promotion step under test is the only writer that ever
   * touches `historyTracking`/`historySequence` — going through
   * `Page.pushRevision` (like `createReadyPage` above) would promote it
   * before the test even starts. `status` is written explicitly: the schema
   * default only fills a HYDRATED document's gap, but `enterTransition`'s
   * CAS pins the literal `status` value, so a raw doc missing it can never
   * enter a transition at all — unrelated to the promotion logic under test.
   */
  async function createUntrackedPageWithRevision(path: string, body = 'v0') {
    const insertResult = await Page.collection.insertOne({
      path,
      status: STATUS_PUBLISHED,
      grant: Page.GRANT_PUBLIC,
      creator: user._id,
      lastUpdateUser: user._id,
      grantedUsers: [user._id],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const pageId = insertResult.insertedId;
    const revision = await Revision.create({ page: pageId, path, body, format: 'markdown', author: user._id });
    await Page.updateOne({ _id: pageId }, { $set: { revision: revision._id } });
    return Page.findById(pageId);
  }

  /**
   * Intercepts only the `findById` call shaped like the promotion step's own
   * fresh read (`.select('path revision historyTracking')` in `rename.ts`) —
   * every other `findById` the command issues passes through to `exec`
   * untouched. `onMatch` decides what a matching call does; callers that need
   * "only the first match" track that themselves via a closed-over flag,
   * since some callers (AC-7) intentionally want every match counted.
   */
  function spyOnPromotionFreshRead(onMatch: (exec: () => Promise<unknown>) => Promise<unknown>) {
    const findById = Page.findById.bind(Page);
    return jest.spyOn(Page, 'findById').mockImplementation((pageId, projection, options) => {
      const query = findById(pageId, projection, options);
      const exec = query.exec.bind(query);
      query.exec = (async () => {
        const selected = query.projection() as Record<string, unknown> | null;
        if (selected?.path === 1 && selected?.revision === 1 && selected?.historyTracking === 1) {
          return onMatch(exec);
        }
        return exec();
      }) as typeof query.exec;
      return query;
    });
  }

  const run = (page, toPath: string, createRedirectPage = false) =>
    renamePageCommand(crowi, {
      page,
      fromPath: page.path,
      toPath,
      fromStatus: page.status ?? null,
      fromStatusPresent: page.status != null,
      operationId: nextOperationId(),
      actor: user._id,
      user,
      source: 'web',
      createRedirectPage,
    });

  describe('AC-1/AC-2: a rename moves the page and records one event', () => {
    test('the payload carries both paths, the redirect result, and subtree false', async () => {
      const page = await createReadyPage('/rename/ac1');
      const outcome = await run(page, '/rename/ac1-moved');

      expect(outcome.status).toBe('committed');
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.path).toBe('/rename/ac1-moved');
      expect(raw.status).toBe(STATUS_PUBLISHED);
      expect(raw.historyTransition).toBeNull();

      const events = await PageHistoryEvent.find({ page: page._id, kind: 'page_renamed' }).lean();
      expect(events).toHaveLength(1);
      expect(events[0].payload).toEqual({ fromPath: '/rename/ac1', toPath: '/rename/ac1-moved', redirectCreated: false, subtree: false });
    });
  });

  describe('AC-24: subtree rename support leaves the single-page path alone', () => {
    test('omitting the subtree inputs files the event under the transition owner with subtree false', async () => {
      const page = await createReadyPage('/rename/ac24');
      const operationId = nextOperationId();

      const outcome = await renamePageCommand(crowi, {
        page,
        fromPath: page.path,
        toPath: '/rename/ac24-moved',
        fromStatus: page.status ?? null,
        fromStatusPresent: page.status != null,
        operationId,
        actor: user._id,
        user,
        source: 'web',
        createRedirectPage: false,
      });

      expect(outcome.status).toBe('committed');
      const events = await PageHistoryEvent.find({ page: page._id, kind: 'page_renamed' }).lean();
      expect(events).toHaveLength(1);
      // The two ids only diverge for a subtree member; every other caller omits
      // `eventOperationId` and must keep the event under the id that owns the
      // transition, since that is what history retrieval groups on.
      expect(events[0].operationId).toBe(operationId);
      expect(events[0].payload.subtree).toBe(false);
    });
  });

  describe('AC-3/AC-4/AC-5: redirectCreated reports what happened, not what was asked', () => {
    test('AC-3: a requested stub is created and recorded true', async () => {
      const page = await createReadyPage('/rename/ac3');
      const outcome = await run(page, '/rename/ac3-moved', true);

      expect(outcome.status).toBe('committed');
      expect(outcome.redirectCreated).toBe(true);
      const stub = await Page.findOne({ path: '/rename/ac3' });
      expect(stub?.redirectTo).toBe('/rename/ac3-moved');

      const event = await PageHistoryEvent.findOne({ page: page._id, kind: 'page_renamed' }).lean();
      expect(event.payload.redirectCreated).toBe(true);
    });

    test('a move that leaves a stub still indexes the moved page under its new path, and one without a stub leaves it to the event', async () => {
      const reindex = jest.spyOn(searchIndex, 'indexPageInSearchById').mockResolvedValue(undefined);
      try {
        const redirected = await createReadyPage('/rename/reindex-stub');
        await run(redirected, '/rename/reindex-stub-moved', true);
        expect(reindex.mock.calls.map(([, id]) => id)).toEqual([String(redirected._id)]);

        reindex.mockClear();
        await run(await createReadyPage('/rename/reindex-plain'), '/rename/reindex-plain-moved');
        expect(reindex).not.toHaveBeenCalled();
      } finally {
        reindex.mockRestore();
      }
    });

    test('AC-4: no stub is requested, none is created, and it is recorded false', async () => {
      const page = await createReadyPage('/rename/ac4');
      await run(page, '/rename/ac4-moved', false);

      expect(await Page.findOne({ path: '/rename/ac4' })).toBeNull();
      const event = await PageHistoryEvent.findOne({ page: page._id, kind: 'page_renamed' }).lean();
      expect(event.payload.redirectCreated).toBe(false);
    });

    test('AC-5: an occupied old path does not fail the rename, it just records false', async () => {
      const page = await createReadyPage('/rename/ac5');
      const outcome = await runWithOccupant(page);

      // The move is durable by the time the stub is attempted, so refusing here
      // would report failure for something that already happened.
      expect(outcome.status).toBe('committed');
      expect(outcome.redirectCreated).toBe(false);
      const event = await PageHistoryEvent.findOne({ page: page._id, kind: 'page_renamed' }).lean();
      expect(event.payload.redirectCreated).toBe(false);
      // The unrelated page that took the old path is untouched.
      const occupant = await Page.findOne({ path: '/rename/ac5' });
      expect(occupant.redirectTo).toBeNull();
    });

    /** Enters the transition, then plants an unrelated page on the vacated path before step 2 runs. */
    async function runWithOccupant(page) {
      const original = Page.findOne.bind(Page);
      const spy = jest.spyOn(Page, 'findOne').mockImplementation((...args: unknown[]) => {
        const filter = args[0] as { path?: string } | undefined;
        if (filter?.path === '/rename/ac5') {
          spy.mockRestore();
          return { exec: async () => ({ _id: new Types.ObjectId(), path: '/rename/ac5' }) } as never;
        }
        return original(...(args as Parameters<typeof original>));
      });
      try {
        return await run(page, '/rename/ac5-moved', true);
      } finally {
        spy.mockRestore();
        await Page.create({
          path: '/rename/ac5',
          creator: user._id,
          lastUpdateUser: user._id,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          redirectTo: null,
          grant: Page.GRANT_PUBLIC,
          status: STATUS_PUBLISHED,
          grantedUsers: [user._id],
        });
      }
    }
  });

  describe('AC-6: an untracked page renames without producing history', () => {
    test('the move succeeds, no event is written, and the sequence does not move', async () => {
      const page = await createUntrackedPage('/rename/ac6');
      const before = await Page.collection.findOne({ _id: page._id });

      const outcome = await run(page, '/rename/ac6-moved');

      expect(outcome.status).toBe('committed');
      const after = await Page.collection.findOne({ _id: page._id });
      expect(after.path).toBe('/rename/ac6-moved');
      expect(await PageHistoryEvent.countDocuments({ page: page._id })).toBe(0);
      expect(after.historySequence).toBe(before.historySequence);
    });
  });

  describe('AC-7: the post-rename page event keeps its current condition', () => {
    test('it fires when no redirect was created and stays silent when one was', async () => {
      const pageEvent = crowi.event('Page');
      const emitted: string[] = [];
      const spy = jest.spyOn(pageEvent, 'emit').mockImplementation(((name: string, ...rest: unknown[]) => {
        if (name === 'update') emitted.push(String((rest[0] as { path?: string })?.path));
        return true;
      }) as never);

      try {
        const noRedirect = await createReadyPage('/rename/ac7-plain');
        await run(noRedirect, '/rename/ac7-plain-moved', false);
        expect(emitted).toContain('/rename/ac7-plain-moved');

        emitted.length = 0;
        const withRedirect = await createReadyPage('/rename/ac7-stub');
        await run(withRedirect, '/rename/ac7-stub-moved', true);
        // The legacy path returns early when it creates a redirect and never
        // emits; keeping that condition is what this asserts.
        expect(emitted).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('AC-12/AC-13: a stalled rename leaves a resumable page', () => {
    test('already-settled is resumed only when the operation event exists', async () => {
      const page = await createReadyPage('/rename/evidence-destination');
      const operationId = nextOperationId();
      const operation = {
        page: page._id,
        fromPath: '/rename/evidence-source',
        toPath: page.path,
        fromStatus: STATUS_PUBLISHED,
        fromStatusPresent: true,
        toStatus: STATUS_PUBLISHED,
        operationId,
        actor: user._id,
        source: 'web',
        command: 'rename',
      } as never;

      expect(await resumeRenameCommand(crowi, operation)).toBe('blocked');
      await PageHistoryEvent.create({
        page: page._id,
        sequence: 99,
        kind: 'page_renamed',
        actor: user._id,
        occurredAt: new Date(),
        operationId,
        source: 'web',
        payload: { fromPath: '/rename/evidence-source', toPath: page.path, redirectCreated: false, subtree: false },
      });
      expect(await resumeRenameCommand(crowi, operation)).toBe('resumed');
    });

    test('AC-12: a failed leaving CAS keeps the page renaming and reports incomplete', async () => {
      const page = await createReadyPage('/rename/ac12');
      // An unrepairable outbox entry stops the leaving CAS from ever committing.
      await Page.updateOne({ _id: page._id }, { $set: { pendingHistoryEntry: { entryId: new Types.ObjectId(), type: 'page_event' } } });

      const outcome = await run(page, '/rename/ac12-moved');

      expect(outcome.status).toBe('incomplete');
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.status).toBe(STATUS_RENAMING);
      expect(raw.historyTransition).not.toBeNull();
      // The path already moved — that is what makes it resumable rather than lost.
      expect(raw.path).toBe('/rename/ac12-moved');
    });

    test('AC-13: afterEnter runs again on resume and finishes the revision path sync', async () => {
      const page = await createReadyPage('/rename/ac13');
      await Page.updateOne({ _id: page._id }, { $set: { pendingHistoryEntry: { entryId: new Types.ObjectId(), type: 'page_event' } } });
      const operationId = nextOperationId();

      // The durable input the operation record would hold. A resume MUST reuse
      // it: by then the page is already at the destination, so re-deriving
      // `fromPath` from the page would describe a second move out of it.
      const durable = {
        fromPath: '/rename/ac13',
        toPath: '/rename/ac13-moved',
        fromStatus: STATUS_PUBLISHED,
        fromStatusPresent: true,
        operationId,
        actor: user._id,
        user,
        source: 'web' as const,
        createRedirectPage: false,
      };

      const stalled = await renamePageCommand(crowi, { page, ...durable });
      expect(stalled.status).toBe('incomplete');

      // Clear the jam and replay the same operation, as repair would.
      await Page.updateOne({ _id: page._id }, { $set: { pendingHistoryEntry: null } });
      const resumed = await renamePageCommand(crowi, { page: await Page.findById(page._id), ...durable });

      expect(resumed.status).toBe('committed');
      const revisions = await Revision.find({ page: page._id }).lean();
      expect(revisions.every((r) => r.path === '/rename/ac13-moved')).toBe(true);
      expect(await PageHistoryEvent.countDocuments({ page: page._id, kind: 'page_renamed' })).toBe(1);
    });
  });

  describe('feature-rename-promotes-untracked-page: rename promotes an untracked (pointer-carrying) page in place', () => {
    test('AC-2: promotes the page, writes the rename event, and the state becomes ready', async () => {
      const page = await createUntrackedPageWithRevision('/rename/untracked-promote');
      const pointerId = page.revision;

      const outcome = await run(page, '/rename/untracked-promote-moved');

      expect(outcome.status).toBe('committed');
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.path).toBe('/rename/untracked-promote-moved');
      expect(raw.historyTracking.state).toBe('ready');
      expect(raw.historySequence).toBe(2);

      const events = await PageHistoryEvent.find({ page: page._id, kind: 'page_renamed' }).lean();
      expect(events).toHaveLength(1);
      expect(events[0].sequence).toBe(2);

      const revision = await Revision.findById(pointerId).lean();
      expect(revision.historySequence).toBe(1);
    });

    test('AC-7: a ready page rename never calls allocateContentSequence and never issues the promotion fresh read', async () => {
      const page = await createReadyPage('/rename/ready-no-promotion');

      const allocateSpy = jest.spyOn(contentSequenceModule, 'allocateContentSequence');
      let promotionFreshReadCalls = 0;
      const findByIdSpy = spyOnPromotionFreshRead(async (exec) => {
        promotionFreshReadCalls += 1;
        return exec();
      });

      let allocateCalls = 0;
      try {
        await run(page, '/rename/ready-no-promotion-moved');
        // Captured BEFORE mockRestore(): restoring a spy resets its own
        // `mock.calls`, so an assertion made after restore would always see
        // zero regardless of what actually happened (see the same trap
        // documented in content-sequence.test.ts's self-heal-exhausted test).
        allocateCalls = allocateSpy.mock.calls.length;
      } finally {
        allocateSpy.mockRestore();
        findByIdSpy.mockRestore();
      }

      expect(allocateCalls).toBe(0);
      expect(promotionFreshReadCalls).toBe(0);
    });

    test('AC-8: a migrating page is never promoted, and its tracking state stays migrating', async () => {
      const page = await createUntrackedPageWithRevision('/rename/migrating');
      await Page.updateOne({ _id: page._id }, { $set: { 'historyTracking.state': 'migrating' } });
      const reloaded = await Page.findById(page._id);

      const allocateSpy = jest.spyOn(contentSequenceModule, 'allocateContentSequence');
      let allocateCalls = 0;
      try {
        await run(reloaded, '/rename/migrating-moved');
        allocateCalls = allocateSpy.mock.calls.length;
      } finally {
        allocateSpy.mockRestore();
      }

      expect(allocateCalls).toBe(0);
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.historyTracking.state).toBe('migrating');
    });

    describe('AC-10: a damaged pointer does not block the move', () => {
      test('the pointer references a Revision that does not exist (dangling)', async () => {
        const page = await createUntrackedPageWithRevision('/rename/dangling');
        await Page.updateOne({ _id: page._id }, { $set: { revision: new Types.ObjectId() } });
        const reloaded = await Page.findById(page._id);

        const allocateSpy = jest.spyOn(contentSequenceModule, 'allocateContentSequence');
        let outcome: Awaited<ReturnType<typeof run>>;
        let allocateCalls = 0;
        try {
          outcome = await run(reloaded, '/rename/dangling-moved');
          allocateCalls = allocateSpy.mock.calls.length;
        } finally {
          allocateSpy.mockRestore();
        }

        expect(outcome.status).toBe('committed');
        expect(allocateCalls).toBe(0);
        const raw = await Page.collection.findOne({ _id: page._id });
        expect(raw.path).toBe('/rename/dangling-moved');
        expect(raw.historyTracking?.state ?? 'untracked').toBe('untracked');
        expect(raw.historySequence ?? 0).toBe(0);
        expect(await PageHistoryEvent.countDocuments({ page: page._id })).toBe(0);
      });

      test('the pointer references a Revision missing the page field (orphan)', async () => {
        const page = await createUntrackedPageWithRevision('/rename/orphan');
        await Revision.updateOne({ _id: page.revision }, { $unset: { page: '' } });
        const reloaded = await Page.findById(page._id);

        const allocateSpy = jest.spyOn(contentSequenceModule, 'allocateContentSequence');
        let outcome: Awaited<ReturnType<typeof run>>;
        let allocateCalls = 0;
        try {
          outcome = await run(reloaded, '/rename/orphan-moved');
          allocateCalls = allocateSpy.mock.calls.length;
        } finally {
          allocateSpy.mockRestore();
        }

        expect(outcome.status).toBe('committed');
        expect(allocateCalls).toBe(0);
        const raw = await Page.collection.findOne({ _id: page._id });
        expect(raw.path).toBe('/rename/orphan-moved');
        expect(await PageHistoryEvent.countDocuments({ page: page._id })).toBe(0);
      });

      test('the pointer references a Revision belonging to a different page (foreign)', async () => {
        const page = await createUntrackedPageWithRevision('/rename/foreign');
        const otherPage = await createUntrackedPageWithRevision('/rename/foreign-other');
        await Page.updateOne({ _id: page._id }, { $set: { revision: otherPage.revision } });
        const reloaded = await Page.findById(page._id);

        const allocateSpy = jest.spyOn(contentSequenceModule, 'allocateContentSequence');
        let outcome: Awaited<ReturnType<typeof run>>;
        let allocateCalls = 0;
        try {
          outcome = await run(reloaded, '/rename/foreign-moved');
          allocateCalls = allocateSpy.mock.calls.length;
        } finally {
          allocateSpy.mockRestore();
        }

        expect(outcome.status).toBe('committed');
        expect(allocateCalls).toBe(0);
        const raw = await Page.collection.findOne({ _id: page._id });
        expect(raw.path).toBe('/rename/foreign-moved');
        expect(await PageHistoryEvent.countDocuments({ page: page._id })).toBe(0);
      });
    });

    test('AC-11: a populated input.page (matching the single-page first-delivery shape) still promotes correctly', async () => {
      const page = await createUntrackedPageWithRevision('/rename/populated');
      const populated = await Page.populatePageData(page, null);

      const outcome = await run(populated, '/rename/populated-moved');

      expect(outcome.status).toBe('committed');
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.path).toBe('/rename/populated-moved');
      expect(raw.historyTracking.state).toBe('ready');
      const events = await PageHistoryEvent.find({ page: page._id, kind: 'page_renamed' }).lean();
      expect(events).toHaveLength(1);
    });

    test('AC-12: an untracked pointer-carrying page already moved to toPath is resumed via the already-settled fallback, without being promoted', async () => {
      const page = await createUntrackedPageWithRevision('/rename/resume-source');
      const operationId = nextOperationId();
      await Page.updateOne({ _id: page._id }, { $set: { path: '/rename/resume-dest' } });

      const operation = {
        page: page._id,
        fromPath: '/rename/resume-source',
        toPath: '/rename/resume-dest',
        fromStatus: STATUS_PUBLISHED,
        fromStatusPresent: true,
        toStatus: STATUS_PUBLISHED,
        operationId,
        actor: user._id,
        source: 'web',
        command: 'rename',
      } as never;

      const allocateSpy = jest.spyOn(contentSequenceModule, 'allocateContentSequence');
      let action: Awaited<ReturnType<typeof resumeRenameCommand>>;
      let allocateCalls = 0;
      try {
        action = await resumeRenameCommand(crowi, operation);
        allocateCalls = allocateSpy.mock.calls.length;
      } finally {
        allocateSpy.mockRestore();
      }

      expect(action).toBe('resumed');
      expect(allocateCalls).toBe(0);
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.historyTracking?.state ?? 'untracked').toBe('untracked');
      expect(await PageHistoryEvent.countDocuments({ page: page._id })).toBe(0);
    });

    test('AC-13: allocated but not materialized reports contended and does not move the page', async () => {
      const page = await createUntrackedPageWithRevision('/rename/materialize-fails');

      const allocateSpy = jest
        .spyOn(contentSequenceModule, 'allocateContentSequence')
        .mockResolvedValueOnce({ allocated: true, sequence: 1, materialized: false, alreadySequenced: false });
      let outcome: Awaited<ReturnType<typeof run>>;
      try {
        outcome = await run(page, '/rename/materialize-fails-moved');
      } finally {
        allocateSpy.mockRestore();
      }

      expect(outcome.status).toBe('contended');
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.path).toBe('/rename/materialize-fails');
      expect(raw.historyTransition).toBeUndefined(); // never entered -- the promotion step returned before runPageTransition ran
    });

    test('AC-14: the promotion fresh read finding no page reports page-missing', async () => {
      const page = await createUntrackedPageWithRevision('/rename/fresh-read-missing');
      let intercepted = false;
      const findByIdSpy = spyOnPromotionFreshRead(async (exec) => {
        if (intercepted) return exec();
        intercepted = true;
        return null;
      });

      let outcome: Awaited<ReturnType<typeof run>>;
      try {
        outcome = await run(page, '/rename/fresh-read-missing-moved');
      } finally {
        findByIdSpy.mockRestore();
      }

      expect(outcome).toMatchObject({ status: 'page-missing' });
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.path).toBe('/rename/fresh-read-missing');
    });

    test('AC-15: an exception in the promotion fresh read reports contended, and the page is not moved', async () => {
      const page = await createUntrackedPageWithRevision('/rename/fresh-read-throws');
      let intercepted = false;
      const findByIdSpy = spyOnPromotionFreshRead(async (exec) => {
        if (intercepted) return exec();
        intercepted = true;
        throw new Error('injected fresh-read failure');
      });

      let outcome: Awaited<ReturnType<typeof run>>;
      try {
        outcome = await run(page, '/rename/fresh-read-throws-moved');
      } finally {
        findByIdSpy.mockRestore();
      }

      expect(outcome.status).toBe('contended');
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.path).toBe('/rename/fresh-read-throws');
      expect(raw.historyTransition).toBeUndefined(); // never entered -- the promotion step returned before runPageTransition ran
    });

    describe('AC-16: pointer ownership checks out, but the allocator itself will not promote', () => {
      test('(a) a degraded page (historyTracking stripped, pointer already sequenced) moves without re-promoting', async () => {
        const page = await createReadyPage('/rename/degraded-sequenced');
        const beforeSequence = (await Page.collection.findOne({ _id: page._id })).historySequence;
        await Page.updateOne({ _id: page._id }, { $unset: { historyTracking: '' } });
        const reloaded = await Page.findById(page._id);

        const outcome = await run(reloaded, '/rename/degraded-sequenced-moved');

        expect(outcome.status).toBe('committed');
        const raw = await Page.collection.findOne({ _id: page._id });
        expect(raw.path).toBe('/rename/degraded-sequenced-moved');
        expect(raw.historyTracking).toBeUndefined();
        expect(raw.historySequence).toBe(beforeSequence);
        expect(await PageHistoryEvent.countDocuments({ page: page._id })).toBe(0);
      });

      test('(b) a page with historySequence explicitly null is promoted and then moves', async () => {
        const page = await createUntrackedPageWithRevision('/rename/null-sequence');
        await Page.updateOne({ _id: page._id }, { $set: { historySequence: null } });
        const reloaded = await Page.findById(page._id);

        const outcome = await run(reloaded, '/rename/null-sequence-moved');

        expect(outcome.status).toBe('committed');
        const raw = await Page.collection.findOne({ _id: page._id });
        expect(raw.path).toBe('/rename/null-sequence-moved');
        expect(raw.historyTracking.state).toBe('ready');
        expect(raw.historySequence).toBe(2);
        expect((await Revision.findById(raw.revision).lean())?.historySequence).toBe(1);
        const events = await PageHistoryEvent.find({ page: page._id, kind: 'page_renamed' }).lean();
        expect(events).toHaveLength(1);
        expect(events[0].sequence).toBe(2);
      });

      test('a demoted page (sequenced history, marked untracked) moves without being promoted and records no event', async () => {
        const page = await createUntrackedPageWithRevision('/rename/demoted');
        await Revision.create({ page: page._id, path: '/rename/demoted', body: 'old', format: 'markdown', author: user._id, historySequence: 1 });
        const reloaded = await Page.findById(page._id);

        const outcome = await run(reloaded, '/rename/demoted-moved');

        expect(outcome.status).toBe('committed');
        const raw = await Page.collection.findOne({ _id: page._id });
        expect(raw.path).toBe('/rename/demoted-moved');
        expect(raw.historyTracking?.state ?? 'untracked').toBe('untracked');
        expect(await PageHistoryEvent.countDocuments({ page: page._id, kind: 'page_renamed' })).toBe(0);
      });

      test('(c) a page whose own outbox is occupied moves without being promoted, and the outbox stays occupied', async () => {
        const page = await createUntrackedPageWithRevision('/rename/outbox-occupied');
        await Page.updateOne({ _id: page._id }, { $set: { pendingHistoryEntry: { entryId: new Types.ObjectId(), type: 'page_event' } } });
        const reloaded = await Page.findById(page._id);

        const outcome = await run(reloaded, '/rename/outbox-occupied-moved');

        expect(outcome.status).toBe('committed');
        const raw = await Page.collection.findOne({ _id: page._id });
        expect(raw.path).toBe('/rename/outbox-occupied-moved');
        expect(raw.historyTracking?.state ?? 'untracked').toBe('untracked');
        expect(raw.pendingHistoryEntry).toBeDefined();
        expect(await PageHistoryEvent.countDocuments({ page: page._id })).toBe(0);
      });
    });
  });

  describe('a redirect stub that cannot be written (RFC-0026 phase 1)', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('returns false and does not propagate a redirect stub target missing error after durable rename', async () => {
      const page = await createReadyPage('/rename/stub-target-missing');
      // The stub Page is created, then vanishes before its first revision is pointed at: the explicit update matches nothing.
      deletePageRowAfterPrepareRevision(crowi, (stub) => stub.path === '/rename/stub-target-missing');

      const outcome = await run(page, '/rename/stub-target-missing-moved', true);

      // The move is durable and reported as such; the stub is simply not there.
      expect(outcome.status).toBe('committed');
      expect(outcome).toMatchObject({ redirectCreated: false });
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.path).toBe('/rename/stub-target-missing-moved');
      expect(raw.historyTransition).toBeNull();
      expect(await Page.countDocuments({ path: '/rename/stub-target-missing' })).toBe(0);
      const events = await PageHistoryEvent.find({ page: page._id, kind: 'page_renamed' }).lean();
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({ redirectCreated: false });
    });
  });

  describe('D-4: 初回/resume-ownのafterEnter先頭でpage-renamed通知、Revision path更新失敗でも通知済、未採用では呼ばない', () => {
    test('the page-renamed notification precedes the revision path sync, and still went out when that sync fails', async () => {
      const page = await createReadyPage('/rename-cmd/d4-first');
      const order: string[] = [];
      const invalidate = jest.spyOn(Page, 'invalidateLiveCollabDoc').mockImplementation(((id: Types.ObjectId, reason: string) => {
        order.push(`invalidate:${String(id)}:${reason}`);
      }) as never);
      const sync = jest.spyOn(Revision, 'updateRevisionListByPath').mockImplementationOnce((async () => {
        order.push('sync');
        throw new Error('sync failed');
      }) as never);
      try {
        await expect(run(page, '/rename-cmd/d4-first-moved')).rejects.toThrow('sync failed');
      } finally {
        invalidate.mockRestore();
        sync.mockRestore();
      }
      expect(order).toEqual([`invalidate:${String(page._id)}:page-renamed`, 'sync']);
    });

    test('a resume of the same operation notifies again; a rename that never entered and an already-settled resend do not', async () => {
      const page = await createReadyPage('/rename-cmd/d4-resume');
      const operationId = nextOperationId();
      const input = {
        page,
        fromPath: page.path,
        toPath: '/rename-cmd/d4-resume-moved',
        fromStatus: page.status ?? null,
        fromStatusPresent: page.status != null,
        operationId,
        actor: user._id,
        user,
        source: 'web' as const,
        createRedirectPage: false,
      };
      const reasons: string[] = [];
      const invalidate = jest.spyOn(Page, 'invalidateLiveCollabDoc').mockImplementation(((_id: Types.ObjectId, reason: string) => {
        reasons.push(reason);
      }) as never);
      try {
        const sync = jest.spyOn(Revision, 'updateRevisionListByPath').mockImplementationOnce((async () => {
          throw new Error('interrupted');
        }) as never);
        await expect(renamePageCommand(crowi, input)).rejects.toThrow('interrupted');
        sync.mockRestore();
        // resume-own: the Page still holds this operation's transition.
        expect((await renamePageCommand(crowi, { ...input, page: await Page.findById(page._id) })).status).toBe('committed');
        expect(reasons).toEqual(['page-renamed', 'page-renamed']);
        // already-settled: nothing enters, nothing is told.
        expect((await renamePageCommand(crowi, { ...input, page: await Page.findById(page._id) })).status).toBe('already-settled');
        // never entered: another operation holds the Page.
        const other = await createReadyPage('/rename-cmd/d4-held');
        await Page.collection.updateOne({ _id: other._id }, { $set: { historyTransition: { operationId: 'someone-else', kind: 'rename' } } });
        const held = await renamePageCommand(crowi, {
          ...input,
          page: other,
          fromPath: other.path,
          toPath: '/rename-cmd/d4-held-moved',
          operationId: nextOperationId(),
        });
        expect(held.status).toBe('owned-elsewhere');
        expect(reasons).toEqual(['page-renamed', 'page-renamed']);
      } finally {
        invalidate.mockRestore();
      }
    });
  });
});

// ---------------------------------------------------------------------------------------------
// RFC-0026 J-5 / L-3: the rename under the activation arm
// ---------------------------------------------------------------------------------------------

describe('rename under the activation arm (RFC-0026 J-5 / L-3)', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const policyModel = require('src/models/page-access-policy') as typeof import('src/models/page-access-policy');
  const renameModule = require('./rename') as typeof import('./rename');
  const writeHelpers = require('src/test/page-write-helpers') as typeof import('src/test/page-write-helpers');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { clearCollections, collectionOf, makeUser, newId, resetNonRootPolicies } = fixtures;
  const { armOff, armOn, confirmationOf, planFor, randomTag, readyPage, runHierarchyCommand } = hierarchy;

  let alice: { _id: Types.ObjectId };

  beforeEach(async () => {
    alice = await makeUser(crowi);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'revisions', 'authorizationoperations', 'pagehistoryoperations', 'pagehistoryevents', 'pointeroperationgates' as never);
    await resetNonRootPolicies();
  });

  /** An untracked Page whose current Revision is its own (or `foreign`'s), written raw so nothing promoted it yet. */
  async function untrackedWithRevision(path: string, options: { foreign?: boolean; missing?: boolean } = {}) {
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const inserted = await Page.collection.insertOne({
      path,
      status: 'published',
      grant: 1,
      creator: alice._id,
      grantedUsers: [alice._id],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const owner = options.foreign ? newId() : inserted.insertedId;
    const revision = options.missing ? { _id: newId() } : await Revision.create({ page: owner, path, body: 'v0', format: 'markdown', author: alice._id });
    await Page.collection.updateOne({ _id: inserted.insertedId }, { $set: { revision: revision._id } });
    return inserted.insertedId;
  }

  it('AC-6: promotes an untracked Page whose Revision is its own before the move, so the move records its event', async () => {
    const tag = randomTag();
    const pageId = await untrackedWithRevision(`/rn-${tag}/a`);
    await armOn('legacy');
    expect((await runHierarchyCommand({ command: 'rename', actor: alice, pageId, newPath: `/rn-${tag}/b` })).kind).toBe('completed');
    expect(await collectionOf('pages').findOne({ _id: pageId })).toMatchObject({ path: `/rn-${tag}/b`, historyTracking: { state: 'ready' } });
    expect(await collectionOf('pagehistoryevents').findOne({ page: pageId, kind: 'page_renamed' })).not.toBeNull();
  });

  it('AC-6: a missing or foreign Revision stays untracked and still moves, with no event', async () => {
    const tag = randomTag();
    const foreign = await untrackedWithRevision(`/rn-${tag}/f`, { foreign: true });
    const missing = await untrackedWithRevision(`/rn-${tag}/m`, { missing: true });
    await armOn('legacy');
    for (const [pageId, name] of [
      [foreign, 'f'],
      [missing, 'm'],
    ] as const) {
      expect((await runHierarchyCommand({ command: 'rename', actor: alice, pageId, newPath: `/rn-${tag}/${name}2` })).kind).toBe('completed');
      const row = await collectionOf('pages').findOne({ _id: pageId });
      expect(row?.path).toBe(`/rn-${tag}/${name}2`);
      expect(row?.historyTracking?.state ?? 'untracked').toBe('untracked');
      expect(await collectionOf('pagehistoryevents').findOne({ page: pageId })).toBeNull();
    }
  });

  it('AC-6: a strict reindex failure keeps the marker; once it is repaired the event and the release land together, and an edit right after follows them', async () => {
    const tag = randomTag();
    const page = await readyPage(`/rn-${tag}/a`, alice);
    await armOn('legacy');
    const strict = jest.spyOn(searchIndex, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: false, reason: 'SEARCH_INDEX_WRITE_FAILED' });
    const key = hierarchy.hierarchyKey();
    expect((await runHierarchyCommand({ command: 'rename', actor: alice, pageId: page._id, newPath: `/rn-${tag}/b`, idempotencyKey: key })).kind).toBe(
      'pending',
    );
    const held = await collectionOf('pages').findOne({ _id: page._id });
    expect(held?.path).toBe(`/rn-${tag}/b`);
    expect(held?.accessPolicyTransition).not.toBeNull();
    expect(await collectionOf('pagehistoryevents').findOne({ page: page._id, kind: 'page_renamed' })).toBeNull();

    strict.mockResolvedValue({ ok: true });
    await collectionOf('authorizationoperations').updateMany({ state: 'pending' }, { $set: { 'lease.until': new Date(0) } });
    expect((await runHierarchyCommand({ command: 'rename', actor: alice, pageId: page._id, newPath: `/rn-${tag}/b`, idempotencyKey: key })).kind).toBe(
      'completed',
    );
    const released = await collectionOf('pages').findOne({ _id: page._id });
    expect(released?.accessPolicyTransition).toBeNull();
    const renamed = await collectionOf('pagehistoryevents').findOne({ page: page._id, kind: 'page_renamed' });
    expect(renamed).not.toBeNull();
    // The next edit is accepted right away, and its history comes after the move's.
    await armOff();
    await writeHelpers.updatePageForTest(page._id, 'after the move', alice);
    const latest = await collectionOf('revisions').find({ page: page._id }).sort({ historySequence: -1 }).limit(1).next();
    expect(latest?.body).toBe('after the move');
    expect(latest?.historySequence).toBeGreaterThan(renamed?.sequence as number);
  });

  it('AC-8: the stub keeps the existing rules (public, the acting user as creator and listed user) even for a private source', async () => {
    const tag = randomTag();
    const page = await readyPage(`/rn-${tag}/private`, alice, { grant: 4, grantedUsers: [alice._id] });
    await armOn('legacy');
    expect((await runHierarchyCommand({ command: 'rename', actor: alice, pageId: page._id, newPath: `/rn-${tag}/moved`, createRedirect: true })).kind).toBe(
      'completed',
    );
    const stub = await collectionOf('pages').findOne({ path: `/rn-${tag}/private` });
    expect(stub).toMatchObject({
      redirectTo: `/rn-${tag}/moved`,
      grant: 1,
      creator: alice._id,
      grantedUsers: [alice._id],
      effectiveAccessPolicyId: null,
      authorizationPath: `/rn-${tag}/private`,
    });
    // A stub is not a creation: it never enters the creation protocol.
    expect(stub?.creationReceipt).toBeUndefined();
  });

  it('AC-8: under model authority the stub starts from the source original pointer and authorization path', async () => {
    const tag = randomTag();
    const root = await policyModel.readPolicyByScope(crowi, { kind: 'root' });
    const page = await readyPage(`/rn-${tag}/a`, alice, { head: root });
    await armOn('model');
    const plan = await planFor({
      command: 'rename',
      actor: alice,
      pageId: page._id,
      oldPath: null,
      newPath: `/rn-${tag}/b`,
      includeDescendants: false,
      createRedirect: true,
      strategy: null,
    });
    expect(
      (await runHierarchyCommand({ command: 'rename', actor: alice, pageId: page._id, newPath: `/rn-${tag}/b`, createRedirect: true, ...confirmationOf(plan) }))
        .kind,
    ).toBe('completed');
    expect(await collectionOf('pages').findOne({ path: `/rn-${tag}/a` })).toMatchObject({
      redirectTo: `/rn-${tag}/b`,
      effectiveAccessPolicyId: root?._id,
      authorizationPath: `/rn-${tag}/a`,
    });
  });

  it('AC-8: an unknown answer is read back by the fixed id, and a path someone else took gets no stub', async () => {
    const tag = randomTag();
    const stubId = newId();
    const Page = crowi.model('Page');
    // The insert lands but the answer is lost: the read-back by the fixed id says it was made.
    const realCreate = Page.createPage.bind(Page);
    jest.spyOn(Page, 'createPage').mockImplementationOnce(async (...args: Parameters<typeof Page.createPage>) => {
      await realCreate(...args);
      throw new Error('answer lost');
    });
    expect(
      await renameModule.createJointRedirectStub(crowi, {
        stubId,
        fromPath: `/rn-${tag}/gone`,
        toPath: `/rn-${tag}/here`,
        user: await hierarchy.loadUser(alice._id),
        authority: 'legacy',
        sourcePointer: null,
        sourceAuthorizationPath: null,
      }),
    ).toBe(true);
    expect(await collectionOf('pages').findOne({ _id: stubId })).toMatchObject({ path: `/rn-${tag}/gone`, redirectTo: `/rn-${tag}/here` });
    // A resend of the same stub finds its own row and reports it made, without a second insert.
    expect(
      await renameModule.createJointRedirectStub(crowi, {
        stubId,
        fromPath: `/rn-${tag}/gone`,
        toPath: `/rn-${tag}/here`,
        user: await hierarchy.loadUser(alice._id),
        authority: 'legacy',
        sourcePointer: null,
        sourceAuthorizationPath: null,
      }),
    ).toBe(true);
    // A different occupant is never overwritten.
    const occupant = await readyPage(`/rn-${tag}/taken`, alice);
    expect(
      await renameModule.createJointRedirectStub(crowi, {
        stubId: newId(),
        fromPath: `/rn-${tag}/taken`,
        toPath: `/rn-${tag}/x`,
        user: await hierarchy.loadUser(alice._id),
        authority: 'legacy',
        sourcePointer: null,
        sourceAuthorizationPath: null,
      }),
    ).toBe(false);
    expect(await collectionOf('pages').findOne({ _id: occupant._id })).toMatchObject({ redirectTo: null });
  });
});
