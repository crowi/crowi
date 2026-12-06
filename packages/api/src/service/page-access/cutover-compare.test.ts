import type { SearchDriver, SearchHits, SearchQuery } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import type { AccessContext } from 'src/service/page-authorization';
import { getPageAuthorizationService } from 'src/service/page-authorization';
import * as evaluator from 'src/service/page-authorization-evaluator';
import { loadRawPageVersionEvidence, setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { readViewer } from 'src/service/page-authorization-read';
import { clearCollections, collectionOf, hexOf, makeUser, newId, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { resetCutover, withCutoverSnapshot } from 'src/test/cutover-fixtures';
import { crowi } from 'src/test/setup';
import {
  COMPARE_REPORTER,
  CompareAttempt,
  type CutoverDiagnostic,
  classifyPageDifference,
  comparePageDecisions,
  compareQueryAuthorization,
  compareSearchAuthorization,
} from './cutover-compare';
import * as compareModule from './cutover-compare';
import { runLegacyAccessBackfill } from './legacy-access-backfill';

/**
 * A: the report-only dual evaluation of the compare mode. Every case migrates a small world with the real backfill,
 * then asks the facade the same questions under the compare snapshot and under the plain legacy snapshot, and checks
 * that the answer is the legacy one and that only the reporter saw the model side.
 */

const pages = () => collectionOf('pages');
let seq = 0;
const nextPath = (label: string) => `/compare/${label}-${Date.now().toString(36)}-${seq++}`;

const insert = async (fields: Record<string, unknown>): Promise<Types.ObjectId> => {
  const _id = newId();
  await pages().insertOne({ path: nextPath('p'), redirectTo: null, status: 'published', revision: newId(), ...fields, _id });
  return _id;
};

async function resetWorld(): Promise<void> {
  await crowi.drainSideEffects();
  await pages().deleteMany({});
  await resetNonRootPolicies();
  await clearCollections('userauthorizationstates', 'pagelinkclaims', 'rolememberships');
  await resetCutover(crowi);
}

const service = () => getPageAuthorizationService(crowi);

async function contextFor(actorId: Types.ObjectId, pageIds: Types.ObjectId[]): Promise<AccessContext> {
  const resolved = await service().resolveAccessContext(actorId, { kind: 'page', pageIds });
  if (resolved.kind !== 'ok') throw new Error(`context ${resolved.kind}`);
  return resolved.context;
}

const snapshotOf = async (id: Types.ObjectId) => (await pages().findOne({ _id: id })) as unknown as { _id: Types.ObjectId };

function captureReports(): CutoverDiagnostic[] {
  const reports: CutoverDiagnostic[] = [];
  jest.spyOn(COMPARE_REPORTER, 'report').mockImplementation((diagnostic) => {
    reports.push(diagnostic);
  });
  return reports;
}

const compare = <T>(fn: () => Promise<T>) => withCutoverSnapshot(crowi, { mode: 'compare' }, fn);
const legacy = <T>(fn: () => Promise<T>) => withCutoverSnapshot(crowi, { mode: 'legacy' }, fn);

describe('cutover compare', () => {
  let creator: { _id: Types.ObjectId };
  let member: { _id: Types.ObjectId };
  let third: { _id: Types.ObjectId };
  let publicPage: Types.ObjectId;
  let ownerPage: Types.ObjectId;
  let restrictedPage: Types.ObjectId;
  let stub: Types.ObjectId;

  beforeEach(async () => {
    await resetWorld();
    creator = await makeUser(crowi);
    member = await makeUser(crowi);
    third = await makeUser(crowi);
    publicPage = await insert({ grant: 1, creator: creator._id });
    ownerPage = await insert({ grant: 4, creator: creator._id, grantedUsers: [creator._id] });
    restrictedPage = await insert({ grant: 2, creator: creator._id, grantedUsers: [creator._id, member._id] });
    const target = await pages().findOne({ _id: ownerPage });
    stub = await insert({ grant: 1, creator: creator._id, redirectTo: target?.path, revision: null });
    await runLegacyAccessBackfill(crowi);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetWorld();
  });

  // Case: AC-11
  describe('point/batch/通知/collab/decideScope・decidePageLinkClaim・decideRevisionPageのlegacy応答保持、shadow例外、降格/redirect/unknown、実配送・writeは1回、forbidden/hiddenはdenial-shape、history markerのみのpending、pointer:null/ACL変化はbackfill-required、allow/deny差の誤正規化なし', () => {
    it('answers every facade surface with the legacy decision under compare and reports the model side only', async () => {
      // Two Pages created after the backfill have no pointer, so every surface has a difference to report.
      const late = await insert({ grant: 1, creator: creator._id });
      const lateRestricted = await insert({ grant: 2, creator: creator._id, grantedUsers: [creator._id] });
      const ids = [publicPage, ownerPage, restrictedPage, late, lateRestricted];
      const ask = async () => {
        const out: Record<string, unknown> = {};
        for (const actor of [creator, member, third]) {
          const context = await contextFor(actor._id, ids);
          for (const id of ids) {
            const snapshot = await snapshotOf(id);
            for (const level of ['read', 'edit', 'manage'] as const)
              out[`point:${hexOf(actor._id)}:${hexOf(id)}:${level}`] = await service().decide(snapshot, context, level);
            out[`scope:${hexOf(actor._id)}:${hexOf(id)}`] = await service().decideScope(snapshot as never, context, 'edit');
            const evidence = await loadRawPageVersionEvidence(crowi, id);
            if (evidence) {
              out[`claim:${hexOf(actor._id)}:${hexOf(id)}`] = await service().decidePageLinkClaim(evidence, context);
              out[`revision:${hexOf(actor._id)}:${hexOf(id)}`] = await service().decideRevisionPage(evidence, context, 'read');
            }
          }
          const batch = await service().decideMany(await Promise.all(ids.map(snapshotOf)), context, 'read');
          out[`batch:${hexOf(actor._id)}`] = [...batch.entries()];
        }
        for (const id of [restrictedPage, late]) {
          const recipients = await service().filterRecipients(await snapshotOf(id), [creator._id, member._id, third._id]);
          out[`recipients:${hexOf(id)}`] = [recipients.allowed.map(hexOf), recipients.dropped.map(hexOf)];
          const probe = service().createCollabAuthorizationProbe();
          const outcome = (await probe(await snapshotOf(id), member._id)) as { kind: string; decisions?: unknown };
          out[`collab:${hexOf(id)}`] = [outcome.kind, outcome.decisions];
        }
        return out;
      };

      const before = await pages().find({}).sort({ _id: 1 }).toArray();
      const plain = await legacy(ask);
      const reports = captureReports();
      const compared = await compare(ask);
      expect(compared).toEqual(plain);
      // The shadow wrote nothing: no Page, claim or state row changed.
      expect(await pages().find({}).sort({ _id: 1 }).toArray()).toEqual(before);
      expect(await collectionOf('pagelinkclaims').countDocuments({ userId: third._id })).toBe(0);

      const surfaces = new Set(reports.map((report) => report.surface));
      for (const surface of ['point', 'batch', 'recipient', 'collab', 'link-claim', 'revision']) expect(surfaces.has(surface as never)).toBe(true);
      // A RESTRICTED member keeps MANAGE under legacy and is EDIT under the model: the intended downgrade.
      expect(reports).toContainEqual(
        expect.objectContaining({
          surface: 'point',
          level: 'manage',
          category: 'restricted-manage-downgrade',
          pageId: hexOf(restrictedPage),
          actorId: hexOf(member._id),
        }),
      );
      // Two refusals of a different shape are the same refusal.
      for (const report of reports.filter((r) => r.legacy !== r.model && r.category === 'denial-shape')) {
        expect(['deny-forbidden', 'deny-hidden']).toContain(report.legacy);
        expect(['deny-forbidden', 'deny-hidden']).toContain(report.model);
      }
      // No allow/deny pair is ever reported as the same refusal.
      expect(reports.filter((r) => r.category === 'denial-shape' && (r.legacy === 'allow' || r.model === 'allow'))).toEqual([]);
    });

    it('keeps the legacy answer when the shadow throws and reports it as unavailable', async () => {
      const reports = captureReports();
      jest.spyOn(evaluator, 'resolveModelAccessContext').mockRejectedValue(new Error('shadow exploded'));
      const context = await compare(() => contextFor(member._id, [restrictedPage]));
      const decision = await compare(async () => service().decide(await snapshotOf(restrictedPage), context, 'read'));
      expect(decision).toBe('allow');
      expect(reports).toContainEqual(expect.objectContaining({ surface: 'point', category: 'shadow-unavailable', model: null }));
    });

    it('delivers to the legacy recipients exactly once', async () => {
      const page = await snapshotOf(restrictedPage);
      const plain = await legacy(() => service().filterRecipients(page, [member._id, third._id, member._id]));
      const reports = captureReports();
      const compared = await compare(() => service().filterRecipients(page, [member._id, third._id, member._id]));
      expect(compared.allowed.map(hexOf)).toEqual(plain.allowed.map(hexOf));
      expect(compared.dropped.map(hexOf)).toEqual(plain.dropped.map(hexOf));
      expect(compared.allowed.map(hexOf)).toEqual([hexOf(member._id)]);
      // The duplicate is folded before anything is decided, so the shadow decides each recipient once too.
      expect(reports.filter((r) => r.surface === 'recipient' && r.actorId === hexOf(member._id)).length).toBeLessThanOrEqual(1);
    });

    it('classifies a history marker alone, a missing pointer, a changed ACL, a stub and an unexplained difference', async () => {
      // A history marker alone holds the legacy answer at pending while the model already allows.
      await pages().updateOne({ _id: publicPage }, { $set: { historyTransition: { operationId: newId() } } });
      expect(await classifyPageDifference(crowi, { pageId: publicPage, actorId: third._id, level: 'read', legacy: 'pending', model: 'allow' })).toBe(
        'legacy-history-pending',
      );
      await pages().updateOne({ _id: publicPage }, { $set: { historyTransition: null } });

      // A Page created after the backfill has no pointer; one whose ACL changed after it points at a stale head.
      const late = await insert({ grant: 1, creator: creator._id });
      expect(await classifyPageDifference(crowi, { pageId: late, actorId: third._id, level: 'read', legacy: 'allow', model: 'deny-forbidden' })).toBe(
        'backfill-required',
      );
      await pages().updateOne({ _id: ownerPage }, { $set: { grant: 1 } });
      expect(await classifyPageDifference(crowi, { pageId: ownerPage, actorId: third._id, level: 'read', legacy: 'allow', model: 'deny-forbidden' })).toBe(
        'backfill-required',
      );

      expect(await classifyPageDifference(crowi, { pageId: stub, actorId: third._id, level: 'read', legacy: 'allow', model: 'deny-forbidden' })).toBe(
        'redirect-target-denied',
      );
      expect(await classifyPageDifference(crowi, { pageId: publicPage, actorId: third._id, level: 'read', legacy: 'allow', model: 'deny-hidden' })).toBe(
        'unexpected',
      );
      // Both refusing is one refusal; an allow against a refusal is never folded into it.
      expect(
        await classifyPageDifference(crowi, { pageId: publicPage, actorId: third._id, level: 'read', legacy: 'deny-forbidden', model: 'deny-hidden' }),
      ).toBe('denial-shape');
      expect(await classifyPageDifference(crowi, { pageId: publicPage, actorId: third._id, level: 'read', legacy: 'allow', model: 'allow' })).toBeNull();
    });
  });

  // Case: AC-12
  describe('ID集合差とcount、level/lifecycle/offset、driver追加1回、通常modeは追加queryゼロ、他要求のshadow state不混入、compare前rebuild必須、backfill後のstale/null indexは再rebuild、稼働中の新規Pageはsearch-recheck-requiredから停止後に再観測', () => {
    it('reports the id set difference and both totals of a list filter, at the level and lifecycle asked', async () => {
      const late = await insert({ grant: 1, creator: creator._id });
      const reports = captureReports();
      await compare(() => readViewer(crowi, third._id, 'read', { lifecycle: 'live' }));
      const sample = reports.find((r) => r.surface === 'query' && r.pageId === hexOf(late));
      expect(sample).toMatchObject({ level: 'read', category: 'backfill-required', legacy: 'allow', model: 'deny-forbidden' });
      const totals = reports.find((r) => r.surface === 'query' && r.pageId === null);
      expect(totals?.count).toBeGreaterThanOrEqual(1);
      expect(Number(totals?.legacy)).toBeGreaterThan(Number(totals?.model));

      reports.length = 0;
      await compareQueryAuthorization(crowi, {
        actorId: third._id,
        level: 'edit',
        lifecycle: 'any',
        legacy: { readFilter: { _id: late } },
        model: async () => ({ readFilter: { _id: { $in: [] } } }),
      });
      expect(reports.every((r) => r.level === 'edit')).toBe(true);
    });

    it('adds no query and no report outside the compare mode, and keeps each request to its own shadow', async () => {
      await insert({ grant: 1, creator: creator._id });
      const reports = captureReports();
      const spy = jest.spyOn(compareModule, 'compareQueryAuthorization');
      await legacy(() => readViewer(crowi, third._id, 'read', { lifecycle: 'live' }));
      expect(spy).not.toHaveBeenCalled();
      expect(reports).toEqual([]);

      const [a, b] = await compare(() =>
        Promise.all([readViewer(crowi, third._id, 'read', { lifecycle: 'live' }), readViewer(crowi, member._id, 'read', { lifecycle: 'live' })]),
      );
      expect(a.readFilter).not.toBe(b.readFilter);
      for (const report of reports) expect([hexOf(third._id), hexOf(member._id)]).toContain(report.actorId);
      expect(new Set(reports.filter((r) => r.pageId === null).map((r) => r.actorId)).size).toBe(reports.filter((r) => r.pageId === null).length);
    });

    it('queries the driver once more with the same keyword, offset and limit, and asks for a rebuild when Mongo cannot explain the difference', async () => {
      const late = await insert({ grant: 1, creator: creator._id });
      const calls: SearchQuery[] = [];
      let stale = true;
      const driver = {
        query: async (query: SearchQuery): Promise<SearchHits> => {
          calls.push(query);
          return stale ? { hits: [{ id: hexOf(publicPage) } as never], total: 2 } : { hits: [{ id: hexOf(publicPage) } as never], total: 1 };
        },
      } as unknown as SearchDriver;
      const query = { keyword: 'k', offset: 10, limit: 5 } as unknown as SearchQuery;
      const reports = captureReports();
      const legacyViewer = await legacy(() => readViewer(crowi, third._id, 'read', { lifecycle: 'live' }));
      const run = () =>
        compareSearchAuthorization(crowi, {
          driver,
          query,
          legacyResult: { hits: [{ id: hexOf(publicPage) } as never, { id: hexOf(late) } as never], total: 2 },
          actorId: third._id,
          legacyFilter: legacyViewer.readFilter,
          shadowViewer: { readFilter: { _id: { $in: [publicPage] } } },
          shadowAuthorization: {} as never,
        });
      await run();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ keyword: 'k', offset: 10, limit: 5, authorization: { authority: 'model', level: 'read' } });
      // The late Page is in the legacy filter only: Mongo explains it, so it is the backfill, not the index.
      expect(reports).toContainEqual(expect.objectContaining({ surface: 'search', pageId: hexOf(late), category: 'backfill-required' }));

      // An id both filters agree on, or totals that differ with the same ids, is the index: rebuild and observe again.
      reports.length = 0;
      await compareSearchAuthorization(crowi, {
        driver,
        query,
        legacyResult: { hits: [{ id: hexOf(publicPage) } as never], total: 1 },
        actorId: third._id,
        legacyFilter: legacyViewer.readFilter,
        shadowViewer: { readFilter: legacyViewer.readFilter },
        shadowAuthorization: {} as never,
      });
      expect(reports).toContainEqual(expect.objectContaining({ surface: 'search', category: 'search-recheck-required', pageId: null, count: 1 }));

      // After the stopped rebuild the same request agrees and nothing is reported.
      stale = false;
      reports.length = 0;
      await compareSearchAuthorization(crowi, {
        driver,
        query,
        legacyResult: { hits: [{ id: hexOf(publicPage) } as never], total: 1 },
        actorId: third._id,
        legacyFilter: legacyViewer.readFilter,
        shadowViewer: { readFilter: legacyViewer.readFilter },
        shadowAuthorization: {} as never,
      });
      expect(reports).toEqual([]);
    });
  });

  // Case: AC-26
  describe('secret/path/body/username/role/link文字列を含むraw errorが出ない、ID/固定code/件数を保持、sample20件制限', () => {
    it('reports a failing shadow with ids and a fixed category only, never the error text', async () => {
      const reports = captureReports();
      const secret = 'mongodb://admin:hunter2@db/crowi /secret/path body-text username role-name https://link.example/x';
      await comparePageDecisions(crowi, {
        surface: 'point',
        level: 'read',
        pageId: publicPage,
        actorId: third._id,
        legacy: 'allow',
        model: async () => {
          throw new Error(secret);
        },
      });
      expect(reports).toEqual([
        { surface: 'point', level: 'read', pageId: hexOf(publicPage), actorId: hexOf(third._id), legacy: 'allow', model: null, category: 'shadow-unavailable' },
      ]);
      expect(JSON.stringify(reports)).not.toMatch(/hunter2|secret|body-text|username|role-name|link\.example/);
      for (const report of reports) expect(Object.keys(report).sort()).toEqual(['actorId', 'category', 'legacy', 'level', 'model', 'pageId', 'surface']);
    });

    it('reports at most twenty ids per attempt, each target and level once, and keeps the totals as a count', async () => {
      const reports = captureReports();
      const attempt = new CompareAttempt();
      const actorId = hexOf(third._id);
      for (let i = 0; i < 25; i++) {
        const pageId = hexOf(new Types.ObjectId());
        attempt.report({ surface: 'batch', level: 'read', category: 'unexpected', pageId, actorId, legacy: 'allow', model: 'deny-hidden' });
        attempt.report({ surface: 'batch', level: 'read', category: 'unexpected', pageId, actorId, legacy: 'allow', model: 'deny-hidden' });
      }
      attempt.report({ surface: 'batch', level: 'read', category: 'unexpected', pageId: null, actorId, legacy: '25', model: '0', count: 25 });
      expect(reports.filter((r) => r.pageId !== null)).toHaveLength(20);
      expect(reports.filter((r) => r.pageId === null)).toEqual([expect.objectContaining({ count: 25, legacy: '25', model: '0' })]);
    });
  });
});
