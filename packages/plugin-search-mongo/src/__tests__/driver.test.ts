import mongoose, { Schema, Types } from 'mongoose';

import type { PluginContext, SearchAuthorizationFilter, SearchQuery } from '@crowi/plugin-api';

import { SEARCH_BATCH_SIZE, buildSnippet, createMongoSearchDriver } from '../driver';
import { keywordRegex } from '../query-builder';
import { startTestMongo, type TestMongo } from './setup';

// Minimal Page / Revision document shapes + schemas mirroring the fields
// the driver reads.
interface TestPage {
  path: string;
  revision?: Types.ObjectId;
  redirectTo?: string | null;
  status: string;
  grant: number;
  grantedUsers: Types.ObjectId[];
  creator?: Types.ObjectId;
  contentType?: string;
  effectiveAccessPolicyId?: Types.ObjectId;
  accessGeneration?: number;
  accessPolicyTransition?: Record<string, unknown>;
}
interface TestRevision {
  path?: string;
  body: string;
}

const PageSchema = new Schema<TestPage>(
  {
    path: { type: String, required: true },
    revision: { type: Schema.Types.ObjectId, ref: 'Revision' },
    redirectTo: { type: String },
    status: { type: String, default: 'published' },
    grant: { type: Number, default: 1 },
    grantedUsers: [{ type: Schema.Types.ObjectId }],
    creator: { type: Schema.Types.ObjectId },
    contentType: { type: String },
    effectiveAccessPolicyId: { type: Schema.Types.ObjectId },
    accessGeneration: { type: Number },
    accessPolicyTransition: { type: Schema.Types.Mixed },
  },
  { timestamps: true },
);
const RevisionSchema = new Schema<TestRevision>({
  path: { type: String },
  body: { type: String, default: '' },
});

let testMongo: TestMongo;
let Page: mongoose.Model<TestPage>;
let Revision: mongoose.Model<TestRevision>;

/** Build a fake PluginContext exposing just `model()` + `log`. */
function makeCtx(): PluginContext {
  const noop = () => {
    /* noop */
  };
  return {
    model: (name: string) => (name === 'Page' ? Page : Revision),
    log: { debug: noop, info: noop, warn: noop, error: noop },
  } as unknown as PluginContext;
}

async function seedPage(opts: {
  path: string;
  body?: string;
  grant?: number;
  status?: string;
  redirectTo?: string | null;
  creator?: Types.ObjectId;
  grantedUsers?: Types.ObjectId[];
  contentType?: string;
  effectiveAccessPolicyId?: Types.ObjectId;
  accessPolicyTransition?: Record<string, unknown>;
}): Promise<Types.ObjectId> {
  const revision = await Revision.create({ path: opts.path, body: opts.body ?? '' });
  const page = await Page.create({
    path: opts.path,
    revision: revision._id,
    status: opts.status ?? 'published',
    grant: opts.grant ?? 1,
    redirectTo: opts.redirectTo,
    creator: opts.creator,
    grantedUsers: opts.grantedUsers ?? [],
    contentType: opts.contentType,
    effectiveAccessPolicyId: opts.effectiveAccessPolicyId,
    accessPolicyTransition: opts.accessPolicyTransition,
  });
  return page._id;
}

/**
 * Insert many published pages with their revisions in two round trips. Page
 * ids are generated in input order, so the result is in `_id` order.
 */
async function seedBulk<T extends { path: string; body: string; grant?: number; effectiveAccessPolicyId?: Types.ObjectId }>(
  specs: T[],
): Promise<Array<T & { id: Types.ObjectId }>> {
  const revisions = specs.map((spec) => ({ _id: new Types.ObjectId(), path: spec.path, body: spec.body }));
  await Revision.insertMany(revisions);
  const pages = specs.map((spec, i) => ({
    _id: new Types.ObjectId(),
    path: spec.path,
    revision: revisions[i]._id,
    status: 'published',
    grant: spec.grant ?? 1,
    grantedUsers: [],
    effectiveAccessPolicyId: spec.effectiveAccessPolicyId,
  }));
  await Page.insertMany(pages);
  return specs.map((spec, i) => ({ ...spec, id: pages[i]._id }));
}

const legacyAuthorization = (overrides: Partial<SearchAuthorizationFilter> = {}): SearchAuthorizationFilter => ({
  level: 'read',
  authority: 'legacy',
  allowedPolicyIds: [],
  allowedClaims: [],
  modelState: 'unavailable',
  ...overrides,
});

const modelAuthorization = (overrides: Partial<SearchAuthorizationFilter> = {}): SearchAuthorizationFilter => ({
  level: 'read',
  authority: 'model',
  allowedPolicyIds: [],
  allowedClaims: [],
  modelState: 'ready',
  ...overrides,
});

beforeAll(async () => {
  testMongo = await startTestMongo();
  Page = mongoose.model('Page', PageSchema);
  Revision = mongoose.model('Revision', RevisionSchema);
});

afterAll(async () => {
  await testMongo.stop();
});

afterEach(async () => {
  await Page.deleteMany({});
  await Revision.deleteMany({});
});

describe('buildSnippet', () => {
  it('wraps the first match in <mark> with ellipsis context', () => {
    const long = `${'x'.repeat(100)} keyword ${'y'.repeat(100)}`;
    const snippet = buildSnippet(long, keywordRegex('keyword') as RegExp);
    expect(snippet).toContain('<mark>keyword</mark>');
    expect(snippet?.startsWith('…')).toBe(true);
    expect(snippet?.endsWith('…')).toBe(true);
  });

  it('returns undefined when there is no match', () => {
    expect(buildSnippet('nothing here', keywordRegex('zzz') as RegExp)).toBeUndefined();
  });
});

describe('mongo search driver — query()', () => {
  it('index() / remove() are no-ops and never throw', async () => {
    const driver = createMongoSearchDriver(makeCtx());
    await expect(driver.index({ id: 'x', path: '/x', body: 'b' })).resolves.toBeUndefined();
    await expect(driver.remove('x')).resolves.toBeUndefined();
  });

  it('D-6のcapability=true', () => {
    expect(createMongoSearchDriver(makeCtx()).supportsAuthorizationFilter).toBe(true);
  });

  it('does not expose a rebuild method', () => {
    const driver = createMongoSearchDriver(makeCtx());
    expect(driver.rebuild).toBeUndefined();
  });

  it('returns no hits for an empty query', async () => {
    await seedPage({ path: '/alpha', body: 'hello world' });
    const driver = createMongoSearchDriver(makeCtx());
    const res = await driver.query({ q: '   ' });
    expect(res.total).toBe(0);
    expect(res.hits).toEqual([]);
  });

  it('matches by path (title) and by body', async () => {
    await seedPage({ path: '/planning/roadmap', body: 'no match in body' });
    await seedPage({ path: '/other', body: 'this mentions planning inside the body' });
    const driver = createMongoSearchDriver(makeCtx());
    const res = await driver.query({ q: 'planning' });
    const paths = res.hits.map((h) => h.path).sort();
    expect(paths).toEqual(['/other', '/planning/roadmap']);
    expect(res.total).toBe(2);
  });

  it('ranks path hits ahead of body-only hits', async () => {
    await seedPage({ path: '/body-only', body: 'the term apple appears here' });
    await seedPage({ path: '/apple-pie', body: 'unrelated' });
    const driver = createMongoSearchDriver(makeCtx());
    const res = await driver.query({ q: 'apple' });
    expect(res.hits[0].path).toBe('/apple-pie');
    expect(res.hits[0].score).toBe(2);
    expect(res.hits[1].path).toBe('/body-only');
    expect(res.hits[1].score).toBe(1);
  });

  it('is case-insensitive', async () => {
    await seedPage({ path: '/Foo', body: 'BarBaz' });
    const driver = createMongoSearchDriver(makeCtx());
    const res = await driver.query({ q: 'barbaz' });
    expect(res.total).toBe(1);
  });

  it('excludes drafts, deleted pages and redirects', async () => {
    await seedPage({ path: '/secret-draft', body: 'topsecret', status: 'draft' });
    await seedPage({ path: '/gone', body: 'topsecret', status: 'deleted' });
    await seedPage({ path: '/redir', body: 'topsecret', redirectTo: '/elsewhere' });
    await seedPage({ path: '/live', body: 'topsecret' });
    const driver = createMongoSearchDriver(makeCtx());
    const res = await driver.query({ q: 'topsecret' });
    expect(res.hits.map((h) => h.path)).toEqual(['/live']);
  });

  describe('RFC-0020 — artifact pages excluded from the BODY pass (AC-CH-9)', () => {
    it('an artifact page is found by path but never by a body-only match', async () => {
      // The body keyword ("kumquat") deliberately does not appear anywhere
      // in the path, so a hit on it can only come from the BODY pass.
      await seedPage({ path: '/artifact-notes', body: 'this html mentions kumquat deep inside', contentType: 'artifact' });
      await seedPage({ path: '/other', body: 'no relevant text here' });
      const driver = createMongoSearchDriver(makeCtx());

      const pathRes = await driver.query({ q: 'artifact-notes' });
      expect(pathRes.hits.map((h) => h.path)).toEqual(['/artifact-notes']);

      const bodyRes = await driver.query({ q: 'kumquat' });
      expect(bodyRes.hits).toEqual([]);
    });

    it('does not let a surplus of artifact pages push a Markdown body hit out of a batch', async () => {
      // More artifact pages than one batch, inserted ahead of the Markdown
      // page so they come first in `_id` order.
      const artifactFlood = Array.from({ length: SEARCH_BATCH_SIZE + 1 }, (_, i) => ({
        path: `/artifact-flood-${i}`,
        status: 'published',
        grant: 1,
        grantedUsers: [],
        contentType: 'artifact',
      }));
      await Page.insertMany(artifactFlood);

      await seedPage({ path: '/markdown-needle', body: 'the term needle-term appears here' });

      const driver = createMongoSearchDriver(makeCtx());
      const res = await driver.query({ q: 'needle-term' });

      expect(res.hits.map((h) => h.path)).toEqual(['/markdown-needle']);
    });
  });

  describe('grant-aware filtering', () => {
    const owner = new Types.ObjectId();
    const viewer = new Types.ObjectId();

    beforeEach(async () => {
      await seedPage({ path: '/public-secret', body: 'secret', grant: 1 });
      await seedPage({ path: '/owner-secret', body: 'secret', grant: 4, creator: owner, grantedUsers: [owner] });
      await seedPage({ path: '/shared-secret', body: 'secret', grant: 3, creator: owner, grantedUsers: [owner, viewer] });
    });

    it('anonymous viewer sees public pages only', async () => {
      const driver = createMongoSearchDriver(makeCtx());
      const res = await driver.query({ q: 'secret' });
      expect(res.hits.map((h) => h.path)).toEqual(['/public-secret']);
    });

    it('non-admin viewer sees public + pages shared with them', async () => {
      const driver = createMongoSearchDriver(makeCtx());
      const q: SearchQuery = { q: 'secret', viewer: { id: viewer.toString(), username: 'viewer' } };
      const res = await driver.query(q);
      expect(res.hits.map((h) => h.path).sort()).toEqual(['/public-secret', '/shared-secret']);
    });

    it('owner sees their own owner-only page', async () => {
      const driver = createMongoSearchDriver(makeCtx());
      const q: SearchQuery = { q: 'secret', viewer: { id: owner.toString(), username: 'owner' } };
      const res = await driver.query(q);
      expect(res.hits.map((h) => h.path).sort()).toEqual(['/owner-secret', '/public-secret', '/shared-secret']);
    });

    it('an administrator gets no exception: a stranger sees public pages only', async () => {
      const driver = createMongoSearchDriver(makeCtx());
      const q: SearchQuery = { q: 'secret', viewer: { id: new Types.ObjectId().toString(), username: 'root' }, authorization: legacyAuthorization() };
      const res = await driver.query(q);
      expect(res.hits.map((h) => h.path)).toEqual(['/public-secret']);
      expect(res.total).toBe(1);
    });
  });

  describe('pageType / pathPrefix filters', () => {
    beforeEach(async () => {
      await seedPage({ path: '/docs/', body: 'topic' });
      await seedPage({ path: '/docs/intro', body: 'topic' });
      await seedPage({ path: '/user/alice/topic', body: 'topic' });
    });

    it('portal type returns directory pages only (excludes /user/)', async () => {
      const driver = createMongoSearchDriver(makeCtx());
      const res = await driver.query({ q: 'topic', grants: { types: ['portal'] } });
      expect(res.hits.map((h) => h.path)).toEqual(['/docs/']);
    });

    it('user type returns /user/ pages only', async () => {
      const driver = createMongoSearchDriver(makeCtx());
      const res = await driver.query({ q: 'topic', grants: { types: ['user'] } });
      expect(res.hits.map((h) => h.path)).toEqual(['/user/alice/topic']);
    });

    it('pathPrefix narrows to a subtree (portal page included, /user/ outside the tree excluded)', async () => {
      const driver = createMongoSearchDriver(makeCtx());
      const res = await driver.query({ q: 'topic', pathPrefix: '/docs/' });
      // Mirrors the ES driver's `wildcard: <prefix>/*`: the subtree includes
      // the portal page itself and its descendants, but nothing outside it.
      expect(res.hits.map((h) => h.path).sort()).toEqual(['/docs/', '/docs/intro']);
    });
  });

  describe('paging', () => {
    beforeEach(async () => {
      for (let i = 0; i < 5; i++) {
        await seedPage({ path: `/page-pg-${i}`, body: 'body' });
      }
    });

    it('respects page + limit', async () => {
      const driver = createMongoSearchDriver(makeCtx());
      const first = await driver.query({ q: 'pg', page: 1, limit: 2 });
      const second = await driver.query({ q: 'pg', page: 2, limit: 2 });
      expect(first.total).toBe(5);
      expect(first.hits).toHaveLength(2);
      expect(second.hits).toHaveLength(2);
      const firstIds = new Set(first.hits.map((h) => h.id));
      expect(second.hits.every((h) => !firstIds.has(h.id))).toBe(true);
    });

    it('caps limit at 200', async () => {
      const driver = createMongoSearchDriver(makeCtx());
      const res = await driver.query({ q: 'pg', limit: 9999 });
      // Only 5 pages exist; the cap doesn't reduce results here but the
      // request must not throw and returns all of them.
      expect(res.total).toBe(5);
      expect(res.hits).toHaveLength(5);
    });
  });

  describe('D-4 authority matrix against a real database', () => {
    it('D-4の実DB authority matrix、legacy deny/model allowとその逆で単一枝のみ、空集合、旧Page、S-2 の marker/status と redirect null・不在の包含、空文字・非空の除外を path/body の hits / total で検証', async () => {
      const viewer = new Types.ObjectId();
      const other = new Types.ObjectId();
      const allowed = new Types.ObjectId();
      const denied = new Types.ObjectId();
      // legacy deny / model allow
      await seedPage({ path: '/mx-private-allowed', body: 'mxkw', grant: 4, creator: other, grantedUsers: [other], effectiveAccessPolicyId: allowed });
      // legacy allow / model deny
      await seedPage({ path: '/mx-public-denied', body: 'mxkw', grant: 1, effectiveAccessPolicyId: denied });
      // pre-model Page: no effective policy
      await seedPage({ path: '/mx-old', body: 'mxkw', grant: 1 });
      // S-2: marker and non-published status are excluded under both authorities
      await seedPage({ path: '/mx-marked', body: 'mxkw', effectiveAccessPolicyId: allowed, accessPolicyTransition: { operationId: new Types.ObjectId() } });
      await seedPage({ path: '/mx-wip', body: 'mxkw', status: 'wip', effectiveAccessPolicyId: allowed });
      // S-2: redirect null and missing are kept, '' and non-empty excluded
      await seedPage({ path: '/mx-redirect-null', body: 'mxkw', redirectTo: null, effectiveAccessPolicyId: allowed });
      await seedPage({ path: '/mx-redirect-empty', body: 'mxkw', redirectTo: '', effectiveAccessPolicyId: allowed });
      await seedPage({ path: '/mx-redirect-set', body: 'mxkw', redirectTo: '/elsewhere', effectiveAccessPolicyId: allowed });
      await Page.collection.updateOne({ path: '/mx-redirect-null' }, { $set: { redirectTo: null } });

      const driver = createMongoSearchDriver(makeCtx());
      const run = async (q: string, authorization: SearchAuthorizationFilter) => {
        const res = await driver.query({ q, viewer: { id: viewer.toString(), username: 'viewer' }, authorization });
        return { paths: res.hits.map((h) => h.path).sort(), total: res.total };
      };

      // body pass
      const legacy = await run('mxkw', legacyAuthorization({ allowedPolicyIds: [allowed.toString()], modelState: 'ready' }));
      // '/mx-old' and '/mx-public-denied' have no redirectTo field at all; '/mx-redirect-null' stores null.
      expect(legacy).toEqual({ paths: ['/mx-old', '/mx-public-denied', '/mx-redirect-null'], total: 3 });
      const model = await run('mxkw', modelAuthorization({ allowedPolicyIds: [allowed.toString()] }));
      expect(model).toEqual({ paths: ['/mx-private-allowed', '/mx-redirect-null'], total: 2 });
      expect(await run('mxkw', modelAuthorization())).toEqual({ paths: [], total: 0 });

      // path pass: same answer
      expect(await run('/mx-', legacyAuthorization())).toEqual({ paths: ['/mx-old', '/mx-public-denied', '/mx-redirect-null'], total: 3 });
      expect(await run('/mx-', modelAuthorization({ allowedPolicyIds: [allowed.toString()] }))).toEqual({
        paths: ['/mx-private-allowed', '/mx-redirect-null'],
        total: 2,
      });

      await expect(
        driver.query({ q: 'mxkw', viewer: { id: viewer.toString(), username: 'viewer' }, authorization: modelAuthorization({ modelState: 'unavailable' }) }),
      ).rejects.toThrow(/unavailable/);
    });
  });

  describe('C-1 claim pairs against a real database', () => {
    it('C-1 の claim pair、page pointer変更、同policy sibling、直接policy許可との対照、2049 claim を切らずに全組の一致・交差組の不一致を実DBで確認', async () => {
      const viewer = { id: new Types.ObjectId().toString(), username: 'viewer' };
      const p1 = new Types.ObjectId();
      const p2 = new Types.ObjectId();
      const a = await seedPage({ path: '/claim-a', body: 'claimkw', grant: 4, effectiveAccessPolicyId: p1 });
      await seedPage({ path: '/claim-sibling', body: 'claimkw', grant: 4, effectiveAccessPolicyId: p1 });
      const c = await seedPage({ path: '/claim-c', body: 'claimkw', grant: 4, effectiveAccessPolicyId: p2 });
      const driver = createMongoSearchDriver(makeCtx());
      const paths = async (authorization: SearchAuthorizationFilter) => {
        const res = await driver.query({ q: 'claimkw', viewer, authorization });
        expect(res.total).toBe(res.hits.length);
        return res.hits.map((h) => h.path).sort();
      };

      // The pair admits its page only, never a sibling under the same policy.
      expect(await paths(modelAuthorization({ allowedClaims: [{ pageId: a.toString(), policyId: p1.toString() }] }))).toEqual(['/claim-a']);
      // Direct policy permission admits every page under it.
      expect(await paths(modelAuthorization({ allowedPolicyIds: [p1.toString()] }))).toEqual(['/claim-a', '/claim-sibling']);

      // The page moves to another policy: the old pair no longer matches it.
      await Page.updateOne({ _id: a }, { $set: { effectiveAccessPolicyId: p2 } });
      expect(await paths(modelAuthorization({ allowedClaims: [{ pageId: a.toString(), policyId: p1.toString() }] }))).toEqual([]);

      // Crossed pairs: (a, p1) and (c, p2) do not admit (a, p2).
      const crossed = [
        { pageId: a.toString(), policyId: p1.toString() },
        { pageId: c.toString(), policyId: p2.toString() },
      ];
      expect(await paths(modelAuthorization({ allowedClaims: crossed }))).toEqual(['/claim-c']);

      // 2049 claims, every one naming a real page, are all used: paging
      // through the result returns each claimed page. The pages share two
      // policies, so every claimed page id and every claimed policy id
      // appears in some claim; a page moved to the other policy is then a
      // crossed pair and must drop out, as must an unclaimed sibling.
      await Page.deleteMany({});
      await Revision.deleteMany({});
      const q1 = new Types.ObjectId();
      const q2 = new Types.ObjectId();
      const claimed = await seedBulk(
        Array.from({ length: 2049 }, (_, i) => ({
          path: `/many-claim-${String(i).padStart(4, '0')}`,
          body: 'manykw',
          grant: 4,
          effectiveAccessPolicyId: i % 2 === 0 ? q1 : q2,
        })),
      );
      await seedPage({ path: '/many-claim-sibling', body: 'manykw', grant: 4, effectiveAccessPolicyId: q1 });
      const manyClaims = claimed.map(({ id, effectiveAccessPolicyId }) => ({ pageId: id.toString(), policyId: effectiveAccessPolicyId.toString() }));
      expect(manyClaims).toHaveLength(2049);

      const collect = async () => {
        const seen: string[] = [];
        let total = -1;
        for (let page = 1; ; page++) {
          const res = await driver.query({ q: 'manykw', viewer, authorization: modelAuthorization({ allowedClaims: manyClaims }), page, limit: 200 });
          total = res.total;
          seen.push(...res.hits.map((h) => h.path));
          if (res.hits.length < 200) break;
        }
        return { total, paths: seen.sort() };
      };

      const everyPair = await collect();
      expect(everyPair.total).toBe(2049);
      expect(everyPair.paths).toEqual(claimed.map(({ path }) => path).sort());

      // Crossed pairs: page 0 moves to q2 and page 1 to q1. Both page ids and
      // both policy ids are still claimed, but not as those pairs.
      await Page.updateOne({ _id: claimed[0].id }, { $set: { effectiveAccessPolicyId: q2 } });
      await Page.updateOne({ _id: claimed[1].id }, { $set: { effectiveAccessPolicyId: q1 } });
      const afterCross = await collect();
      expect(afterCross.total).toBe(2047);
      expect(afterCross.paths).toEqual(
        claimed
          .slice(2)
          .map(({ path }) => path)
          .sort(),
      );
    }, 60_000);
  });

  describe('D-3 exact totals past one batch', () => {
    it('D-3の5001件以上のpath/body検索、境界page、認可条件に一致しない文書をcountしない、path/body重複を1件としてcount。T-5のcreator欠損・legacy grantを持つdirect DB edit/import相当の行はcountに残る', async () => {
      const viewer = new Types.ObjectId();
      const stranger = new Types.ObjectId();
      const pathPages = Array.from({ length: SEARCH_BATCH_SIZE + 1 }, (_, i) => ({
        path: `/bigkw-path-${String(i).padStart(5, '0')}`,
        status: 'published',
        grant: 1,
        grantedUsers: [],
      }));
      await Page.insertMany(pathPages);
      // Matches both path and body: counted once, as a path hit.
      await seedPage({ path: '/bigkw-both', body: 'bigkw in the body too' });
      // Direct DB edit / import: restricted, no creator, the viewer listed in grantedUsers.
      await seedPage({ path: '/bigkw-creatorless', body: 'x', grant: 3, grantedUsers: [viewer] });
      await Page.collection.updateOne({ path: '/bigkw-creatorless' }, { $unset: { creator: '' } });
      // Not authorized for the viewer: never counted.
      await seedPage({ path: '/bigkw-private', body: 'bigkw', grant: 4, creator: stranger, grantedUsers: [stranger] });
      await seedPage({ path: '/private-body', body: 'bigkw', grant: 4, creator: stranger, grantedUsers: [stranger] });
      // Body-only candidates spanning more than one batch: every tenth one
      // does not match, so body matches and body candidates cross the batch
      // boundary at different positions.
      const bodyCandidateCount = SEARCH_BATCH_SIZE + 600;
      const bodyCandidates = await seedBulk(
        Array.from({ length: bodyCandidateCount }, (_, i) => ({
          path: `/body-only-${String(i).padStart(5, '0')}`,
          body: i % 10 === 9 ? 'unrelated text' : `mentions bigkw (${i})`,
        })),
      );
      const bodyIds = bodyCandidates.filter((_, i) => i % 10 !== 9).map(({ id }) => id.toString());
      expect(bodyIds.length).toBeGreaterThan(SEARCH_BATCH_SIZE);

      const driver = createMongoSearchDriver(makeCtx());
      const q = { q: 'bigkw', viewer: { id: viewer.toString(), username: 'viewer' }, authorization: legacyAuthorization() };
      const pathTotal = SEARCH_BATCH_SIZE + 1 + 2;
      const total = pathTotal + bodyIds.length;
      const first = await driver.query({ ...q, page: 1, limit: 10 });
      expect(first.total).toBe(total);

      // The page straddling the path/body boundary: the last path hits, then the first body hits.
      const pathBoundary = await driver.query({ ...q, page: Math.floor(pathTotal / 200) + 1, limit: 200 });
      expect(pathBoundary.total).toBe(total);
      const offset = pathTotal % 200;
      expect(pathBoundary.hits).toHaveLength(200);
      expect(pathBoundary.hits.slice(0, offset).every((h) => h.score === 2)).toBe(true);
      expect(pathBoundary.hits.slice(offset).map((h) => h.id)).toEqual(bodyIds.slice(0, 200 - offset));
      expect(pathBoundary.hits.slice(offset).every((h) => h.score === 1)).toBe(true);

      // The page straddling the body pass's candidate batch boundary.
      const bodyBoundaryIndex = bodyCandidates.slice(0, SEARCH_BATCH_SIZE).filter((_, i) => i % 10 !== 9).length;
      const bodyBoundaryPage = Math.floor((pathTotal + bodyBoundaryIndex) / 200) + 1;
      const bodyBoundary = await driver.query({ ...q, page: bodyBoundaryPage, limit: 200 });
      expect(bodyBoundary.total).toBe(total);
      const bodyStart = (bodyBoundaryPage - 1) * 200 - pathTotal;
      expect(bodyBoundary.hits.map((h) => h.id)).toEqual(bodyIds.slice(bodyStart, bodyStart + 200));
      expect(bodyStart).toBeLessThan(bodyBoundaryIndex);
      expect(bodyStart + 200).toBeGreaterThan(bodyBoundaryIndex);

      // The last page holds the remainder of the body hits.
      const lastPage = Math.ceil(total / 200);
      const last = await driver.query({ ...q, page: lastPage, limit: 200 });
      expect(last.hits.map((h) => h.id)).toEqual(bodyIds.slice((lastPage - 1) * 200 - pathTotal));

      const all = new Set<string>();
      for (let page = 1; page <= lastPage; page++) {
        for (const hit of (await driver.query({ ...q, page, limit: 200 })).hits) all.add(hit.path);
      }
      expect(all.size).toBe(total);
      expect(all.has('/bigkw-creatorless')).toBe(true);
      expect(all.has('/bigkw-private')).toBe(false);
      expect(all.has('/private-body')).toBe(false);
      expect(all.has('/body-only-00009')).toBe(false);
    }, 120_000);
  });

  describe('legacy product regression', () => {
    it('AC-9のlegacy正常fixture、S-2の除外条件、paging、artifact、snippet回帰', async () => {
      const viewer = new Types.ObjectId();
      await seedPage({ path: '/reg/plan-a', body: 'nothing' });
      await seedPage({ path: '/reg/other', body: `${'x'.repeat(80)} the plan is here ${'y'.repeat(80)}` });
      await seedPage({ path: '/reg/shared', body: 'plan shared', grant: 3, grantedUsers: [viewer] });
      await seedPage({ path: '/reg/artifact', body: 'plan in html', contentType: 'artifact' });
      await seedPage({ path: '/reg/draft', body: 'plan', status: 'draft' });
      await seedPage({ path: '/reg/marked', body: 'plan', accessPolicyTransition: { operationId: new Types.ObjectId() } });
      await seedPage({ path: '/reg/redirect', body: 'plan', redirectTo: '' });

      const driver = createMongoSearchDriver(makeCtx());
      const q = { q: 'plan', viewer: { id: viewer.toString(), username: 'viewer' } };
      const res = await driver.query(q);
      expect(res.total).toBe(3);
      expect(res.hits[0]).toMatchObject({ path: '/reg/plan-a', score: 2, snippet: '/reg/<mark>plan</mark>-a' });
      const bodyHits = res.hits.slice(1);
      expect(bodyHits.map((h) => h.path).sort()).toEqual(['/reg/other', '/reg/shared']);
      const long = bodyHits.find((h) => h.path === '/reg/other');
      expect(long?.snippet).toContain('<mark>plan</mark>');
      expect(long?.snippet?.startsWith('…')).toBe(true);

      const page2 = await driver.query({ ...q, page: 2, limit: 2 });
      expect(page2.total).toBe(3);
      expect(page2.hits).toHaveLength(1);

      // The artifact is still found by its path.
      expect((await driver.query({ ...q, q: 'artifact' })).hits.map((h) => h.path)).toEqual(['/reg/artifact']);
    });
  });
});

describe('mongo search driver — bodies read', () => {
  const findsOn = () => {
    const calls: Array<{ filter: Record<string, any>; projection: string }> = [];
    const original = Revision.find.bind(Revision);
    jest.spyOn(Revision, 'find').mockImplementation(((filter: Record<string, any>) => {
      const query = original(filter);
      const select = query.select.bind(query);
      query.select = ((projection: string) => {
        calls.push({ filter, projection });
        return select(projection);
      }) as typeof query.select;
      return query;
    }) as typeof Revision.find);
    return calls;
  };

  afterEach(() => jest.restoreAllMocks());

  it('reads only the bodies of the hits it returns, on the first page and on a later one', async () => {
    const ids: Types.ObjectId[] = [];
    for (let i = 0; i < 6; i++) ids.push(await seedPage({ path: `/bodies-${i}`, body: `the needle number ${i}` }));
    const revisionOf = async (pageId: Types.ObjectId) => String((await Page.findById(pageId).lean())?.revision);
    const driver = createMongoSearchDriver(makeCtx());

    for (const page of [1, 2]) {
      const calls = findsOn();
      const res = await driver.query({ q: 'needle', page, limit: 2 });
      jest.restoreAllMocks();

      const returned = ids.slice((page - 1) * 2, page * 2);
      expect(res.total).toBe(6);
      expect(res.hits.map((h) => h.id)).toEqual(returned.map(String));
      expect(res.hits.map((h) => h.snippet)).toEqual(returned.map((_, i) => `the <mark>needle</mark> number ${(page - 1) * 2 + i}`));
      const bodyReads = calls.filter((call) => call.projection.includes('body'));
      expect(bodyReads).toHaveLength(1);
      expect(bodyReads[0].filter._id.$in.map(String)).toEqual(await Promise.all(returned.map(revisionOf)));
    }
  });

  it('keeps a hit without its snippet when the body is gone by the time it is read', async () => {
    await seedPage({ path: '/vanishing', body: 'the needle' });
    const original = Revision.find.bind(Revision);
    jest.spyOn(Revision, 'find').mockImplementation(((filter: Record<string, unknown>) => {
      const query = original(filter);
      if (!('body' in filter)) {
        const exec = query.exec.bind(query);
        query.exec = (async () => {
          await Revision.deleteMany({});
          return exec();
        }) as typeof query.exec;
      }
      return query;
    }) as typeof Revision.find);

    const res = await createMongoSearchDriver(makeCtx()).query({ q: 'needle' });

    expect(res.total).toBe(1);
    expect(res.hits).toEqual([{ id: expect.any(String), path: '/vanishing', score: 1 }]);
  });
});

describe('同一fixtureでlive queryのhits/total、no rebuild', () => {
  it('answers the same fixture live from the collection under each authority, with exact totals and nothing to rebuild', async () => {
    const policy = new Types.ObjectId();
    const owner = new Types.ObjectId();
    await seedPage({ path: '/fixture/policy-shared', body: 'fixture body', grant: 4, creator: owner, effectiveAccessPolicyId: policy });
    await seedPage({ path: '/fixture/public-unpointed', body: 'fixture body', grant: 1 });
    await seedPage({ path: '/fixture/marked', body: 'fixture body', grant: 1, effectiveAccessPolicyId: policy, accessPolicyTransition: { operationId: 'op' } });
    const driver = createMongoSearchDriver(makeCtx());
    expect(driver.rebuild).toBeUndefined();
    const viewer = { id: new Types.ObjectId().toString(), username: 'viewer' };

    const legacy = await driver.query({ q: 'fixture', viewer, authorization: legacyAuthorization() } as SearchQuery);
    const model = await driver.query({ q: 'fixture', viewer, authorization: modelAuthorization({ allowedPolicyIds: [policy.toString()] }) } as SearchQuery);
    // A Page held by a transition marker is left out under either authority.
    expect({ paths: legacy.hits.map((hit) => hit.path).sort(), total: legacy.total }).toEqual({ paths: ['/fixture/public-unpointed'], total: 1 });
    expect({ paths: model.hits.map((hit) => hit.path), total: model.total }).toEqual({ paths: ['/fixture/policy-shared'], total: 1 });

    // A write lands at once: no index stands between the Page and the next query.
    await seedPage({ path: '/fixture/late', body: 'fixture body', grant: 1, effectiveAccessPolicyId: policy });
    const after = await driver.query({ q: 'fixture', viewer, authorization: modelAuthorization({ allowedPolicyIds: [policy.toString()] }) } as SearchQuery);
    expect(after.total).toBe(2);
  });
});
