import { validateEnvelopeField } from 'src/models/authorization-operation';
import * as planner from 'src/service/page-access/batch-move-planner';
import { SCALE_TIMEOUT_MS, useBatchMoveScale } from 'src/test/batch-move-scale-fixtures';

/** `/pages/batch-moves*` at the size limits: 500 Pages and 500 replaced stubs. */
describe('Routes /api/pages/batch-moves at the Page limits (Hono)', () => {
  const { tagOf, pagesCollection, nextKey, operationOf, moveOf, preview, execute, tokenOf, finish, bulkPages, acceptInvalidations } = useBatchMoveScale();

  it(
    'accepts 500 Pages, answers 202 past the deadline and finishes with the same key (AC-21)',
    async () => {
      const ids = await bulkPages(Array.from({ length: 500 }, (_, i) => `${tagOf()}/big/p${String(i).padStart(3, '0')}`));
      const moves = [moveOf('/big', '/moved')];
      const token = await tokenOf(moves);
      const realNow = Date.now.bind(Date);
      const original = planner.planBatchMove;
      let calls = 0;
      jest.spyOn(planner, 'planBatchMove').mockImplementation(async (...args) => {
        const result = await original(...args);
        // The second plan is the re-check under the gate: the clock passes the budget there, and it still completes.
        if (++calls === 2) jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 60_000);
        return result;
      });
      const key = nextKey();

      const first = await execute(moves, token, key);
      expect(first.status).toBe(202);
      expect(first.body.retryAt).toBeNull();
      expect((await operationOf(key)).progress.extensionSealed).toBe(true);
      jest.restoreAllMocks();
      acceptInvalidations();

      const replanned = jest.spyOn(planner, 'planBatchMove');
      const started = Date.now();
      const done = await finish(moves, token, key);
      console.log(`500 Pages resumed in ${Date.now() - started}ms`);
      expect(done.status).toBe(200);
      expect(replanned).not.toHaveBeenCalled();
      expect(done.body.counts).toMatchObject({ pages: 500, moved: 500 });
      expect(await pagesCollection().countDocuments({ _id: { $in: ids }, path: { $regex: `^${tagOf()}/moved/` }, accessPolicyTransition: null })).toBe(500);
      const operation = await operationOf(key);
      for (const field of ['intent', 'progress', 'result'] as const) expect(validateEnvelopeField(operation[field])).toBeNull();
      expect(JSON.stringify(operation.intent).length + JSON.stringify(operation.result).length).toBeLessThan(2000);
    },
    SCALE_TIMEOUT_MS,
  );

  it(
    'accepts 500 moving Pages that replace 500 redirect stubs (AC-27)',
    async () => {
      await bulkPages(Array.from({ length: 500 }, (_, i) => `${tagOf()}/src/p${i}`));
      await bulkPages(
        Array.from({ length: 500 }, (_, i) => `${tagOf()}/dst/p${i}`),
        { redirectTo: `${tagOf()}/gone` },
      );
      const shown = await preview([moveOf('/src', '/dst')]);
      expect(shown.status).toBe(200);
      expect(shown.body).toMatchObject({ canExecute: true, limits: { pages: 500 } });
    },
    SCALE_TIMEOUT_MS,
  );
});
