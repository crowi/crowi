import fs from 'node:fs';
import path from 'node:path';
import type { UserDocument } from 'src/models/user';
import { crowi } from 'src/test/setup';
import { creationFor, updatePageForTest } from 'src/test/page-write-helpers';

/**
 * RFC-0017 Phase 1 §D1/§D7/§D8/§D9/§D10 — the `Page` model lifecycle
 * contract: every mutation that durably changes `path`/`status`/removes a
 * row advances `collabLifecycleVersion` in the SAME `updateOne`, and the
 * typed emit/skip invalidation option controls ONLY the best-effort
 * `crowi:force-reload` prompt.
 *
 * Uses the `page-external-edit.test.ts` stub pattern: `crowi.collabAttachment
 * = { invalidatePages: jest.fn(), shutdown: async () => undefined }` +
 * `toHaveBeenCalledWith([pageId], reason)`.
 *
 * Covers AC-20..33.
 */
const seedUser = (suffix: string) =>
  new Promise<UserDocument>((resolve, reject) => {
    const User = crowi.model('User');
    User.createUserByEmailAndPassword(
      `Epoch ${suffix}`,
      `epoch-${suffix}`,
      `epoch-${suffix}@example.com`,
      'password123',
      'en',
      async (err: Error | null, user: UserDocument) => {
        if (err) return reject(err);
        user.status = User.STATUS_ACTIVE;
        await user.save();
        resolve(user);
      },
    );
  });

describe('Page lifecycle — RFC-0017 Phase 1 collabLifecycleVersion contract', () => {
  const Page = () => crowi.model('Page');
  const PageYjsUpdate = () => crowi.model('PageYjsUpdate');

  const withInvalidateSpy = async (fn: (invalidatePages: jest.Mock) => Promise<void>) => {
    const invalidatePages = jest.fn(async () => undefined);
    const previous = crowi.collabAttachment;
    crowi.collabAttachment = { invalidatePages, shutdown: async () => undefined };
    try {
      await fn(invalidatePages);
    } finally {
      crowi.collabAttachment = previous;
    }
  };

  test('AC-20/AC-30: Page.rename advances the epoch in the SAME updateOne as the path write, and emits page-renamed right after', async () => {
    await withInvalidateSpy(async (invalidatePages) => {
      const user = await seedUser('rename-a');
      const page = await Page().createPage('/epoch-rename-a', 'body', user, { creation: creationFor(user) });
      expect(page.collabLifecycleVersion).toBe(0);

      const renamed = await Page().rename(page, '/epoch-rename-a-renamed', user, {});
      const moved = await Page().findById(page._id).exec();
      expect(moved.path).toBe('/epoch-rename-a-renamed');
      expect(moved.collabLifecycleVersion).toBe(1);
      await Promise.resolve();
      expect(invalidatePages).toHaveBeenCalledWith([page._id.toString()], 'page-renamed');
      expect(renamed).toBeTruthy();
    });
  });

  test('AC-30: page-renamed still emits even when the follow-up Revision.updateRevisionListByPath throws', async () => {
    await withInvalidateSpy(async (invalidatePages) => {
      const user = await seedUser('rename-revision-throw');
      const page = await Page().createPage('/epoch-rename-revision-throw', 'body', user, { creation: creationFor(user) });
      const Revision = crowi.model('Revision');
      const spy = jest.spyOn(Revision, 'updateRevisionListByPath').mockImplementationOnce(async () => {
        throw new Error('simulated revision-path rewrite failure');
      });

      try {
        await expect(Page().rename(page, '/epoch-rename-revision-throw-2', user, {})).rejects.toThrow('simulated revision-path rewrite failure');
      } finally {
        spy.mockRestore();
      }

      // The path write + epoch advance already landed before the throwing
      // follow-up step, and the emit was wired immediately after that write
      // (§D7/AC-30) — so it must have fired despite the later throw.
      const moved = await Page().findById(page._id).exec();
      expect(moved.path).toBe('/epoch-rename-revision-throw-2');
      expect(moved.collabLifecycleVersion).toBe(1);
      await Promise.resolve();
      expect(invalidatePages).toHaveBeenCalledWith([page._id.toString()], 'page-renamed');
    });
  });

  test('AC-22/AC-25: a skip-mode rename suppresses the page-renamed prompt but STILL advances the epoch', async () => {
    await withInvalidateSpy(async (invalidatePages) => {
      const user = await seedUser('rename-skip');
      const page = await Page().createPage('/epoch-rename-skip', 'body', user, { creation: creationFor(user) });

      await Page().rename(page, '/epoch-rename-skip-2', user, { invalidation: { mode: 'skip', reason: 'internal-repair' } });
      const moved = await Page().findById(page._id).exec();
      expect(moved.collabLifecycleVersion).toBe(1);
      await Promise.resolve();
      expect(invalidatePages).not.toHaveBeenCalled();
    });
  });

  test('AC-26: Page.completelyDeletePage emits page-deleted for the typed user-facing hard delete, deletes PageYjsUpdate rows (privacy), and emits even if later cleanup throws', async () => {
    await withInvalidateSpy(async (invalidatePages) => {
      const user = await seedUser('hard-delete');
      const page = await Page().createPage('/epoch-hard-delete', 'body', user, { creation: creationFor(user) });
      await PageYjsUpdate().create({ pageId: page._id, payload: Buffer.from([1]), createdAt: new Date() });

      await Page().completelyDeletePage(page, user, { deletion: { mode: 'user_hard_delete', actor: user._id } });

      const gone = await Page().findById(page._id).exec();
      expect(gone).toBeNull();
      expect(await PageYjsUpdate().countDocuments({ pageId: page._id }).exec()).toBe(0);
      await Promise.resolve();
      expect(invalidatePages).toHaveBeenCalledWith([page._id.toString()], 'page-deleted');
      expect(invalidatePages).toHaveBeenCalledTimes(1);
    });
  });

  test('AC-26: completelyDeletePage with mode:"skip" (internal revert cleanup) does not emit', async () => {
    await withInvalidateSpy(async (invalidatePages) => {
      const user = await seedUser('hard-delete-skip');
      const page = await Page().createPage('/epoch-hard-delete-skip', 'body', user, { creation: creationFor(user) });

      await Page().completelyDeletePage(page, user, {
        invalidation: { mode: 'skip', reason: 'revert-deleted' },
        deletion: { mode: 'redirect_stub_cleanup', actor: user._id },
      });
      await Promise.resolve();
      expect(invalidatePages).not.toHaveBeenCalled();
    });
  });

  test('AC-27: draft cancel (Page.removePage with mode:"emit") emits page-deleted and deletes PageYjsUpdate rows (privacy)', async () => {
    await withInvalidateSpy(async (invalidatePages) => {
      const user = await seedUser('draft-cancel');
      const page = await Page().createPage('/epoch-draft-cancel', 'body', user, { creation: creationFor(user), grant: 1 });
      await PageYjsUpdate().create({ pageId: page._id, payload: Buffer.from([1]), createdAt: new Date() });

      await Page().removePage(page, {
        invalidation: { mode: 'emit', reason: 'page-deleted', target: 'live-page' },
        deletion: { mode: 'creation_cancel', actor: user._id },
      });

      expect(await Page().findById(page._id).exec()).toBeNull();
      expect(await PageYjsUpdate().countDocuments({ pageId: page._id }).exec()).toBe(0);
      await Promise.resolve();
      expect(invalidatePages).toHaveBeenCalledWith([page._id.toString()], 'page-deleted');
    });
  });

  test('AC-27: Page.removePage with explicit internal cleanup does not over-fire', async () => {
    await withInvalidateSpy(async (invalidatePages) => {
      const user = await seedUser('remove-default-skip');
      const page = await Page().createPage('/epoch-remove-default-skip', 'body', user, { creation: creationFor(user) });

      await Page().removePage(page, { deletion: { mode: 'internal_cleanup', actor: null } });
      await Promise.resolve();
      expect(invalidatePages).not.toHaveBeenCalled();
    });
  });

  test('AC-27: draft-cancel invalidation fires immediately after Page deletion while later cleanup is still pending', async () => {
    await withInvalidateSpy(async (invalidatePages) => {
      const user = await seedUser('draft-cancel-order');
      const page = await Page().createPage('/epoch-draft-cancel-order', 'body', user, { creation: creationFor(user), grant: 1 });
      const Revision = crowi.model('Revision');
      let resolveCleanup: (() => void) | undefined;
      let markCleanupStarted: (() => void) | undefined;
      const cleanupStarted = new Promise<void>((resolve) => {
        markCleanupStarted = resolve;
      });
      const cleanupGate = new Promise<void>((resolve) => {
        resolveCleanup = resolve;
      });
      const revisionSpy = jest.spyOn(Revision, 'removeRevisionsByPageId').mockImplementationOnce(() => {
        markCleanupStarted?.();
        return cleanupGate;
      });

      try {
        const deletion = Page().removePage(page, {
          invalidation: { mode: 'emit', reason: 'page-deleted', target: 'live-page' },
          deletion: { mode: 'creation_cancel', actor: user._id },
        });
        await cleanupStarted;

        expect(await Page().findById(page._id).exec()).toBeNull();
        expect(invalidatePages).toHaveBeenCalledWith([page._id.toString()], 'page-deleted');

        resolveCleanup?.();
        await deletion;
      } finally {
        resolveCleanup?.();
        revisionSpy.mockRestore();
      }
    });
  });

  test('AC-27: draft-cancel invalidation does not fire when Page deletion fails', async () => {
    await withInvalidateSpy(async (invalidatePages) => {
      const user = await seedUser('draft-cancel-delete-failure');
      const page = await Page().createPage('/epoch-draft-cancel-delete-failure', 'body', user, { creation: creationFor(user), grant: 1 });
      const deleteSpy = jest.spyOn(Page(), 'deleteOne').mockRejectedValueOnce(new Error('delete failed'));

      try {
        await expect(
          Page().removePage(page, {
            invalidation: { mode: 'emit', reason: 'page-deleted', target: 'live-page' },
            deletion: { mode: 'creation_cancel', actor: user._id },
          }),
        ).rejects.toThrow('delete failed');

        await Promise.resolve();
        expect(invalidatePages).not.toHaveBeenCalled();
        expect(await Page().findById(page._id).exec()).not.toBeNull();
      } finally {
        deleteSpy.mockRestore();
      }
    });
  });

  test('AC-33: an absent collabAttachment (CLI / pre-boot) never breaks a rename', async () => {
    const previous = crowi.collabAttachment;
    crowi.collabAttachment = null;
    try {
      const user = await seedUser('no-attachment');
      const page = await Page().createPage('/epoch-no-attachment', 'body', user, { creation: creationFor(user) });
      await expect(Page().rename(page, '/epoch-no-attachment-renamed', user, {})).resolves.toBeTruthy();
    } finally {
      crowi.collabAttachment = previous;
    }
  });

  describe('deletePage/revertDeletedPage/renameTree自体のcaseを削除し、live command（trash/restore/subtree rename）のepoch caseは維持', () => {
    test('the dead statics are gone from the Page model; trash, restore and subtree rename keep their epoch cases in their command tests', () => {
      for (const name of ['deletePage', 'revertDeletedPage', 'renameTree', 'pushToGrantedUsers', 'updateRevision']) {
        expect((Page() as unknown as Record<string, unknown>)[name]).toBeUndefined();
      }
      // The live commands that replaced them are the hierarchy and history commands, whose epoch cases live beside them.
      for (const file of [
        '../service/page-history/commands/trash.test.ts',
        '../service/page-history/commands/restore.test.ts',
        '../service/page-history/commands/subtree-rename.test.ts',
      ]) {
        expect(fs.existsSync(path.join(__dirname, file))).toBe(true);
      }
    });
  });

  describe('D-8: restore/HTTP本文置換の遅延cleanup直前に新epoch checkpoint/append、旧scope以外は残る。journal-only overloadはPageを書かない', () => {
    const append = (pageId: unknown, epoch: number | null) =>
      PageYjsUpdate().collection.insertOne({
        pageId,
        payload: Buffer.from([epoch ?? 9]),
        createdAt: new Date(),
        ...(epoch === null ? {} : { collabLifecycleVersion: epoch }),
      });

    test('an HTTP body replace cleans only the epochs it superseded, even when a new-epoch checkpoint and append land right before the cleanup', async () => {
      const user = await seedUser('d8-http');
      const page = await Page().createPage('/epoch-d8-http', 'body', user, { creation: creationFor(user) });
      await append(page._id, 0);
      await append(page._id, null);
      const deleteMany = PageYjsUpdate().deleteMany.bind(PageYjsUpdate());
      const spy = jest.spyOn(PageYjsUpdate(), 'deleteMany').mockImplementation(((filter: unknown) => {
        const query = deleteMany(filter as never);
        const exec = query.exec.bind(query);
        query.exec = (async () => {
          await Page().collection.updateOne({ _id: page._id }, { $set: { yjsState: Buffer.from([1]), yjsCheckpointAt: new Date() } });
          await append(page._id, 1);
          return exec();
        }) as typeof query.exec;
        return query;
      }) as never);
      try {
        await updatePageForTest(page, 'replaced body', user);
        await crowi.drainSideEffects();
      } finally {
        spy.mockRestore();
      }
      const row = await Page().collection.findOne({ _id: page._id });
      expect(row.collabLifecycleVersion).toBe(1);
      expect(row.yjsState).toBeTruthy();
      expect(
        (await PageYjsUpdate().collection.find({ pageId: page._id }).toArray()).map((r: { collabLifecycleVersion?: number }) => r.collabLifecycleVersion),
      ).toEqual([1]);
    });

    test('the journal-only cleanup never writes the Page and removes only the named epoch and older', async () => {
      const user = await seedUser('d8-journal');
      const page = await Page().createPage('/epoch-d8-journal', 'body', user, { creation: creationFor(user) });
      await Page().collection.updateOne({ _id: page._id }, { $set: { yjsState: Buffer.from([4]), collabLifecycleVersion: 4 } });
      await append(page._id, 2);
      await append(page._id, 3);
      await append(page._id, 4);
      const before = await Page().collection.findOne({ _id: page._id });
      expect(await Page().purgeCollabLineage(page._id, { previousEpoch: 3 })).toBe('cleaned');
      expect(await Page().collection.findOne({ _id: page._id })).toEqual(before);
      expect(
        (await PageYjsUpdate().collection.find({ pageId: page._id }).toArray()).map((r: { collabLifecycleVersion?: number }) => r.collabLifecycleVersion),
      ).toEqual([4]);
    });
  });
});
