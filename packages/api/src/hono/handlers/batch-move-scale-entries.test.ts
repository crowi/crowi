import * as operations from 'src/service/page-access/authorization-operations';
import { SCALE_TIMEOUT_MS, useBatchMoveScale } from 'src/test/batch-move-scale-fixtures';

/** `/pages/batch-moves*` with many entries: apart from the Page limits so neither file holds a shard. */
describe('Routes /api/pages/batch-moves with many entries (Hono)', () => {
  const { tagOf, nextKey, moveOf, tokenOf, finish, bulkPages } = useBatchMoveScale();

  it(
    'renews the lease for every entry and every row of 30 one-Page entries (AC-21)',
    async () => {
      const names = Array.from({ length: 30 }, (_, i) => String(i).padStart(3, '0'));
      await bulkPages(names.map((name) => `${tagOf()}/e${name}`));
      const moves = names.map((name) => moveOf(`/e${name}`, `/f${name}`));
      const token = await tokenOf(moves);
      const renewals = jest.spyOn(operations, 'renewOperation');

      const done = await finish(moves, token, nextKey());

      expect(done.status).toBe(200);
      expect(done.body.counts).toMatchObject({ entries: 30, pages: 30, moved: 30 });
      // Re-planned entry by entry, sealed, scanned and moved: each pass renews once per entry or row.
      expect(renewals.mock.calls.length).toBeGreaterThan(30 * 4);
    },
    SCALE_TIMEOUT_MS,
  );
});
