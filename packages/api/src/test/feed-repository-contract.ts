import type { FeedCreateInput, FeedRepository } from 'src/repository/feed-repository';

export type FeedRepositoryHarness = Readonly<{
  repository: () => FeedRepository;
  /** A fresh user id (24 hex). */
  newUserId: () => string;
  /** Remove every feed. */
  clear: () => Promise<void>;
}>;

const DEFINITION: FeedCreateInput['definition'] = {
  schemaVersion: 1,
  match: [{ field: 'path', op: 'prefix', values: ['/a'] }],
  sort: { by: 'updatedAt', dir: 'desc' },
};

export const describeFeedRepositoryContract = (name: string, harness: FeedRepositoryHarness): void => {
  describe(`FeedRepository contract: ${name}`, () => {
    const input = (ownerId: string, extra: Partial<FeedCreateInput> = {}): FeedCreateInput => ({
      ownerId,
      name: 'feed',
      description: null,
      visibility: 'private',
      definition: DEFINITION,
      ...extra,
    });

    beforeEach(() => harness.clear());

    it('creates, finds and updates a feed of its owner only', async () => {
      const repository = harness.repository();
      const owner = harness.newUserId();
      const other = harness.newUserId();
      const created = await repository.create(input(owner, { description: 'd' }));
      expect(created).toMatchObject({ ownerId: owner, name: 'feed', description: 'd', visibility: 'private', definition: DEFINITION });
      expect(created.createdAt).toBeInstanceOf(Date);
      expect(await repository.findById(created.id)).toEqual(created);

      expect(await repository.updateByOwner(created.id, other, { name: 'stolen' })).toBeNull();
      const updated = await repository.updateByOwner(created.id, owner, { name: 'renamed', description: null });
      expect(updated).toMatchObject({ name: 'renamed', description: null, definition: DEFINITION });
      expect(updated?.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime());
    });

    it('deletes by owner, and by id only for a workspace feed', async () => {
      const repository = harness.repository();
      const owner = harness.newUserId();
      const own = await repository.create(input(owner));
      const shared = await repository.create(input(owner, { visibility: 'workspace' }));

      expect(await repository.deleteByOwner(own.id, harness.newUserId())).toBe(false);
      expect(await repository.deleteWorkspaceById(own.id)).toBe(false);
      expect(await repository.deleteByOwner(own.id, owner)).toBe(true);
      expect(await repository.findById(own.id)).toBeNull();
      expect(await repository.deleteWorkspaceById(shared.id)).toBe(true);
      expect(await repository.deleteWorkspaceById(shared.id)).toBe(false);
    });

    it('treats a malformed id as a miss', async () => {
      const repository = harness.repository();
      const owner = harness.newUserId();
      for (const id of ['', 'nope', '0123', 'g'.repeat(24)]) {
        expect(await repository.findById(id)).toBeNull();
        expect(await repository.updateByOwner(id, owner, { name: 'x' })).toBeNull();
        expect(await repository.deleteByOwner(id, owner)).toBe(false);
        expect(await repository.deleteWorkspaceById(id)).toBe(false);
      }
    });

    it('counts per owner and lists by scope, newest first, paging by position', async () => {
      const repository = harness.repository();
      const owner = harness.newUserId();
      const other = harness.newUserId();
      const mine = await repository.create(input(owner, { name: 'mine' }));
      const mineShared = await repository.create(input(owner, { name: 'mine-shared', visibility: 'workspace' }));
      const theirsShared = await repository.create(input(other, { name: 'theirs-shared', visibility: 'workspace' }));
      await repository.create(input(other, { name: 'theirs-private' }));

      expect(await repository.countByOwner(owner)).toBe(2);
      expect(await repository.countByOwner(harness.newUserId())).toBe(0);

      const list = async (scope: 'mine' | 'shared' | 'all') => (await repository.listVisible({ actorId: owner, scope, limit: 10 })).rows.map((r) => r.name);
      expect((await list('mine')).sort()).toEqual(['mine', 'mine-shared']);
      expect((await list('shared')).sort()).toEqual(['mine-shared', 'theirs-shared']);
      expect((await list('all')).sort()).toEqual(['mine', 'mine-shared', 'theirs-shared']);

      const seen: string[] = [];
      let position: { updatedAt: Date; id: string } | undefined;
      for (;;) {
        const page = await repository.listVisible({ actorId: owner, scope: 'all', position, limit: 1 });
        expect(page.rows.length).toBe(1);
        expect(page.rows[0]).not.toHaveProperty('definition');
        seen.push(page.rows[0].id);
        if (!page.hasMore) break;
        position = { updatedAt: page.rows[0].updatedAt, id: page.rows[0].id };
      }
      const expected = [mine, mineShared, theirsShared]
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || b.id.localeCompare(a.id))
        .map((r) => r.id);
      expect(seen).toEqual(expected);
    });
  });
};
