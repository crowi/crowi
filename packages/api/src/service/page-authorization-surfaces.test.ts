import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as contract from '@crowi/api-contract';
import type { SearchDriver } from '@crowi/plugin-api';
import { OpenAPIHono } from '@hono/zod-openapi';
import mongoose, { mongo, Types } from 'mongoose';
import * as readEvidence from 'src/models/page-read-evidence';
import { binding, captureNativeCalls, captureQueries, collectionOf, publishPolicy, resetNonRootPolicies, accessKeyFor } from 'src/test/authorization-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';
import ts from 'typescript';
import * as evaluator from './page-authorization-evaluator';
import { setRequestAuthorityForTests } from './page-authorization-evaluator';
import { buildPageListReadFilter } from 'src/models/page-list-read-filter';
import { authorizePageRead, authorizePagesRead, readPageListScope, readViewer } from './page-authorization-read';

const SRC = path.resolve(__dirname, '..');
const read = (relative: string): string => fs.readFileSync(path.join(SRC, relative), 'utf8');

/** Source with comments removed, so a word in a doc comment never counts as a call. */
const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const sliceBetween = (source: string, start: RegExp, end: RegExp): string => {
  const from = source.search(start);
  if (from < 0) throw new Error(`no match for ${start}`);
  const rest = source.slice(from);
  const to = rest.slice(1).search(end);
  return to < 0 ? rest : rest.slice(0, to + 1);
};

/** Every production module under `src`: no test, type test, declaration or fixture. */
const productionFiles = (dir = SRC, out: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'test' || entry.name === '__fixtures__') continue;
      productionFiles(full, out);
    } else if (entry.name.endsWith('.ts') && !/\.(test|test-d|d)\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
};

const countIn = (pattern: RegExp): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const file of productionFiles()) {
    const found = (stripComments(fs.readFileSync(file, 'utf8')).match(pattern) ?? []).length;
    if (found > 0) counts[path.relative(SRC, file)] = found;
  }
  return counts;
};

type ImportEdge = { specifier: string; resolved: string | null; typeOnly: boolean; kind: 'static' | 'export' | 'require' | 'dynamic'; insideFunction: boolean };

const resolveSpecifier = (from: string, specifier: string): string | null => {
  let base: string;
  if (specifier.startsWith('src/')) base = path.join(SRC, specifier.slice(4));
  else if (specifier.startsWith('.')) base = path.resolve(path.dirname(from), specifier);
  else return null;
  for (const candidate of [`${base}.ts`, path.join(base, 'index.ts')]) if (fs.existsSync(candidate)) return candidate;
  return null;
};

/** Every module edge of one file from its TypeScript AST, with whether it only carries types. */
function importEdges(file: string): ImportEdge[] {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const edges: ImportEdge[] = [];
  const add = (specifier: string, typeOnly: boolean, kind: ImportEdge['kind'], node: ts.Node) => {
    let insideFunction = false;
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isFunctionLike(parent)) insideFunction = true;
    }
    edges.push({ specifier, resolved: resolveSpecifier(file, specifier), typeOnly, kind, insideFunction });
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const allTypes =
        !!clause &&
        (clause.isTypeOnly ||
          (!clause.name &&
            !!clause.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.every((element) => element.isTypeOnly)));
      add(node.moduleSpecifier.text, allTypes, 'static', node);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const allTypes =
        node.isTypeOnly || (!!node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.every((element) => element.isTypeOnly));
      add(node.moduleSpecifier.text, allTypes, 'export', node);
    } else if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0].text, false, 'dynamic', node);
      else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') add(node.arguments[0].text, false, 'require', node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return edges;
}

/** Every module reachable from `file` over edges that load code at run time. */
function runtimeClosure(file: string): Set<string> {
  const seen = new Set<string>();
  const queue = [file];
  while (queue.length > 0) {
    const current = queue.pop() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const edge of importEdges(current)) if (!edge.typeOnly && edge.resolved) queue.push(edge.resolved);
  }
  seen.delete(file);
  return seen;
}

const abs = (relative: string) => path.join(SRC, relative);
const FACADE = abs('service/page-authorization.ts');
const EVALUATOR = abs('service/page-authorization-evaluator.ts');
const READ_ADAPTER = abs('service/page-authorization-read.ts');
const PAGE = abs('models/page.ts');
const LOWER = abs('models/page-read-evidence.ts');
const LIST_FILTER = abs('models/page-list-read-filter.ts');

describe('read surfaces through one authorization facade (RFC-0026 read surfaces)', () => {
  describe('D-8のproduction呼び出し厳密inventoryとR-1のimport方向・normalizer再export同一性', () => {
    describe('D-8 inventory of direct legacy checks', () => {
      describe('leaves one direct isGrantedFor call (isUnlinkable) beside the method definition', () => {
        it('D-8のproduction呼び出し厳密inventoryとR-1のimport方向・normalizer再export同一性', () => {
          expect(countIn(/\.isGrantedFor\(/g)).toEqual({ 'models/page.ts': 1 });
          expect(countIn(/methods\.isGrantedFor = /g)).toEqual({ 'models/page.ts': 1 });
          const page = stripComments(read('models/page.ts'));
          const unlinkable = page.slice(page.indexOf('pageSchema.methods.isUnlinkable = '), page.indexOf('pageSchema.methods.unlink = '));
          expect(unlinkable).toContain('this.isGrantedFor(userData)');
        });
      });

      describe('builds the legacy grant clause only in legacyReadFilter and the mutation-side path match', () => {
        it('D-8のproduction呼び出し厳密inventoryとR-1のimport方向・normalizer再export同一性', () => {
          const calls = countIn(/visiblePageGrantOr\(/g);
          // Each file's count includes the definition, if it holds one.
          expect(calls).toEqual({ 'models/page-list-read-filter.ts': 1, 'models/page-visibility.ts': 2 });
          expect(stripComments(read('models/page-visibility.ts')).match(/export function visiblePageGrantOr\(/g)).toHaveLength(1);
          const filterLeaf = stripComments(read('models/page-list-read-filter.ts'));
          const legacy = filterLeaf.slice(
            filterLeaf.indexOf('export function legacyReadFilter('),
            filterLeaf.indexOf('export function buildModelReadFilterFromSets('),
          );
          expect(legacy).toContain('visiblePageGrantOr(actorId)');
          const facade = stripComments(read('service/page-authorization.ts'));
          expect(facade).toContain('isLegacyPageGrantedFor(');
          expect(facade).not.toMatch(/isGrantedFor\(|visiblePageGrantOr\(/);
        });
      });

      describe('keeps the creator list read behind the Page repository adapter', () => {
        it('calls findListByCreator in production only from that adapter', () => {
          const sites: string[] = [];
          for (const file of productionFiles()) {
            const source = stripComments(fs.readFileSync(file, 'utf8'));
            if (/\.findListByCreator\(/.test(source)) sites.push(path.relative(SRC, file));
          }
          expect(sites).toEqual(['repository/mongoose/page-repository.ts']);
        });
      });

      describe('lets only the mutation-side member enumerations use the user overload of findListByStartWith', () => {
        it('D-8のproduction呼び出し厳密inventoryとR-1のimport方向・normalizer再export同一性', () => {
          const sites: string[] = [];
          for (const file of productionFiles()) {
            const source = stripComments(fs.readFileSync(file, 'utf8'));
            for (const match of source.matchAll(/\.findListByStartWith\(\s*[^,]+,\s*([^,]+),/g)) sites.push(`${path.relative(SRC, file)} ${match[1].trim()}`);
          }
          expect(sites.sort()).toEqual(
            [
              'hono/handlers/page.ts user',
              'hono/handlers/page.ts user',
              'models/page.ts viewer',
              'repository/mongoose/page-repository.ts viewer',
              // The legacy move preview counts exactly the members the legacy subtree rename would enumerate.
              'service/page-access/move-preview.ts request.actor',
              'service/page-history/commands/subtree-rename.ts input.user as UserDocument',
            ].sort(),
          );
          // The legacy path match is built only by that overload.
          expect(countIn(/[^d]startWithPageListMatch\(/g)).toEqual({ 'models/page-visibility.ts': 1, 'models/page.ts': 1 });
        });
      });
    });

    describe('the sidebar and page-name completion reads', () => {
      it('call each repository operation from one service, run one Page.find each in the repository, and re-read the output rows in the access adapter only', () => {
        expect(countIn(/\.listChildDescendants\(/g)).toEqual({ 'service/page-children.ts': 1 });
        expect(countIn(/\.findAutocompleteCandidates\(/g)).toEqual({ 'service/page-autocomplete.ts': 1 });
        expect(countIn(/projectChildCallerAccess\(/g)).toEqual({ 'adapters/mongoose/page-list-read-authorizer.ts': 1 });
        expect(countIn(/findChildSegments/g)).toEqual({});
        const repository = stripComments(read('repository/mongoose/page-repository.ts'));
        expect(sliceBetween(repository, /listChildDescendants: async/, /findAutocompleteCandidates: async/).match(/\.find\(/g)).toHaveLength(1);
        expect(sliceBetween(repository, /findAutocompleteCandidates: async/, /locatePortal: async/).match(/\.find\(/g)).toHaveLength(1);
        const adapter = stripComments(read('adapters/mongoose/page-list-read-authorizer.ts'));
        expect(sliceBetween(adapter, /const projectChildCallerAccess = async/, /const projectCallerAccess: /).match(/Page\.find\(/g)).toHaveLength(1);
        // The route holds no Page model for the completion, and the services reach no model or concrete repository.
        expect(stripComments(read('hono/handlers/autocomplete.ts'))).not.toMatch(/model\('Page'\)/);
        for (const file of ['service/page-children.ts', 'service/page-autocomplete.ts', 'service/page-children-grouping.ts']) {
          expect({ file, models: /models\/|mongoose|repository\/mongoose/.test(stripComments(read(file))) }).toEqual({ file, models: false });
        }
      });
    });

    describe('R-1 import direction', () => {
      describe('keeps the shared list-filter leaf free of the facade, evaluator, Page model and read adapter, directly and transitively', () => {
        it('D-8のproduction呼び出し厳密inventoryとR-1のimport方向・normalizer再export同一性', () => {
          const forbidden = [FACADE, EVALUATOR, READ_ADAPTER, PAGE];
          const direct = importEdges(LIST_FILTER)
            .filter((edge) => !edge.typeOnly)
            .map((edge) => edge.resolved);
          for (const target of forbidden)
            expect({ target: path.relative(SRC, target), direct: direct.includes(target) }).toEqual({ target: path.relative(SRC, target), direct: false });
          const closure = runtimeClosure(LIST_FILTER);
          for (const target of forbidden)
            expect({ target: path.relative(SRC, target), reached: closure.has(target) }).toEqual({ target: path.relative(SRC, target), reached: false });
        });
      });

      describe('keeps the read-evidence module free of the facade, evaluator, Page model and read adapter, directly and transitively', () => {
        it('D-8のproduction呼び出し厳密inventoryとR-1のimport方向・normalizer再export同一性', () => {
          const forbidden = [FACADE, EVALUATOR, READ_ADAPTER, PAGE];
          const direct = importEdges(LOWER).map((edge) => edge.resolved);
          for (const target of forbidden)
            expect({ target: path.relative(SRC, target), direct: direct.includes(target) }).toEqual({ target: path.relative(SRC, target), direct: false });
          const closure = runtimeClosure(LOWER);
          for (const target of forbidden)
            expect({ target: path.relative(SRC, target), transitive: closure.has(target) }).toEqual({ target: path.relative(SRC, target), transitive: false });
        });
      });

      describe('loads the read adapter from the Page model only inside a static, and captures evidence through the lower module alone', () => {
        it('D-8のproduction呼び出し厳密inventoryとR-1のimport方向・normalizer再export同一性', () => {
          const edges = importEdges(PAGE).filter((edge) => edge.resolved === READ_ADAPTER);
          expect(edges.filter((edge) => !edge.typeOnly).map((edge) => ({ kind: edge.kind, insideFunction: edge.insideFunction }))).toEqual([
            { kind: 'dynamic', insideFunction: true },
          ]);
          expect(importEdges(PAGE).some((edge) => edge.resolved === FACADE && !edge.typeOnly)).toBe(false);

          const page = stripComments(read('models/page.ts'));
          const hook = page.slice(page.indexOf("pageSchema.pre('init'"), page.indexOf("pageEvent.on('create'"));
          expect(hook).toContain('captureReadPageEvidence(this, raw)');
          expect(importEdges(PAGE).find((edge) => edge.specifier === './page-read-evidence')).toMatchObject({ typeOnly: false, kind: 'static' });
        });
      });

      describe('keeps the facade off the Page model at run time, the evaluator on its raw reader, and page-visibility on the viewer type only', () => {
        it('D-8のproduction呼び出し厳密inventoryとR-1のimport方向・normalizer再export同一性', () => {
          expect(importEdges(FACADE).some((edge) => edge.resolved === PAGE && !edge.typeOnly)).toBe(false);
          expect(importEdges(EVALUATOR).some((edge) => edge.resolved === PAGE && !edge.typeOnly)).toBe(true);
          const visibility = importEdges(abs('models/page-visibility.ts')).filter((edge) => edge.resolved === READ_ADAPTER);
          expect(visibility.map((edge) => edge.typeOnly)).toEqual([true]);
        });
      });

      describe('re-exports the very normalizer every existing caller already uses', () => {
        it('D-8のproduction呼び出し厳密inventoryとR-1のimport方向・normalizer再export同一性', () => {
          expect(evaluator.normalizeDecisionPageEvidence).toBe(readEvidence.normalizeDecisionPageEvidence);
        });
      });
    });
  });

  describe('surface parity for one actor', () => {
    const PREFIX = '/read-surfaces-parity/';
    const TOKEN = 'rsparity';
    const { Decimal128, Double, Int32, Long } = mongo;
    const revisions = () => mongoose.connection.collection('revisions');
    const PREFIX_PATTERN = { $regex: `^${PREFIX}` };
    let actor: { _id: Types.ObjectId };
    let token: string;
    let other: { _id: Types.ObjectId };

    beforeAll(async () => {
      const created = await createTestUser({ name: 'Surface Parity', username: 'surfaceParity', email: 'surface-parity@example.com' });
      actor = created.user;
      token = created.accessToken;
      other = (await createTestUser({ name: 'Surface Other', username: 'surfaceParityOther', email: 'surface-parity-other@example.com' })).user;
    });

    afterEach(async () => {
      setRequestAuthorityForTests(crowi, null);
      jest.restoreAllMocks();
      await collectionOf('pages').deleteMany({ path: PREFIX_PATTERN });
      await revisions().deleteMany({ path: PREFIX_PATTERN });
      await resetNonRootPolicies();
    });

    const UNSET = Symbol('unset');
    // label, fields, visible under live, visible under any; `closed` puts the row under a policy the actor cannot read.
    type Fixture = [label: string, fields: Record<string, unknown>, live: boolean, any: boolean, closed?: true];
    const fixtures = (): Fixture[] => [
      ['public', {}, true, true],
      ['restricted-granted', { grant: 2, grantedUsers: [actor._id] }, true, true],
      ['restricted-denied', { grant: 2, grantedUsers: [] }, false, false, true],
      ['own-draft', { status: 'draft', creator: actor._id }, true, true],
      ['foreign-draft', { status: 'draft' }, false, false],
      ['renaming', { status: 'renaming' }, false, false],
      ['marker', { accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } }, false, false],
      ['trashed', { status: 'deleted' }, false, true],
      ['creatorless-granted', { grant: 2, creator: UNSET, grantedUsers: [actor._id] }, false, false],
      ['status-invalid', { status: 'archived' }, false, false],
      ['grant-decimal', { grant: new Decimal128('1') }, false, false],
      ['grant-int64', { grant: Long.fromNumber(1) }, true, true],
      ['grant-int32', { grant: new Int32(2), grantedUsers: [actor._id] }, true, true],
      ['grant-double', { grant: new Double(2), grantedUsers: [actor._id] }, true, true],
      ['reference-invalid', { creator: 'not-an-object-id' }, false, false],
      ['reference-wrapped', { creator: { _id: actor._id } }, false, false],
      ['generation-invalid', { accessGeneration: -1 }, false, false],
      ['generation-int64', { accessGeneration: Long.fromNumber(2) }, true, true],
      ['generation-int32', { accessGeneration: new Int32(2) }, true, true],
      ['generation-double', { accessGeneration: new Double(2) }, true, true],
      ['generation-decimal', { accessGeneration: Decimal128.fromString('2') }, false, false],
    ];

    async function insertFixtures(rows: Fixture[]): Promise<Map<string, Types.ObjectId>> {
      const everyone = (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;
      const open = await publishPolicy(crowi, [binding('role', everyone, 'read'), binding('user', other._id, 'manage')]);
      const closed = await publishPolicy(crowi, [binding('user', other._id, 'manage')]);
      const ids = new Map<string, Types.ObjectId>();
      for (const [label, fields, , , isClosed] of rows) {
        const _id = new Types.ObjectId();
        const revision = new Types.ObjectId();
        const pagePath = `${PREFIX}${TOKEN}-${label}`;
        // A revision of its own, so a portal lookup of the fixture has a body to populate.
        await revisions().insertOne({ _id: revision, path: pagePath, body: label, format: 'markdown', page: _id, author: other._id, createdAt: new Date() });
        const doc: Record<string, unknown> = {
          _id,
          path: pagePath,
          revision,
          status: 'published',
          grant: 1,
          creator: other._id,
          grantedUsers: [],
          redirectTo: null,
          effectiveAccessPolicyId: isClosed ? closed._id : open._id,
          accessGeneration: 1,
          ...fields,
        };
        for (const key of Object.keys(doc)) if (doc[key] === UNSET) delete doc[key];
        await collectionOf('pages').insertOne(doc);
        ids.set(label, _id);
      }
      return ids;
    }

    const withSearchDriver = async (ids: Types.ObjectId[], fn: () => Promise<void>) => {
      const registries = crowi.pluginRegistries;
      if (!registries) throw new Error('plugin registries not initialized');
      const driver: SearchDriver = {
        supportsAuthorizationFilter: true,
        async index() {},
        async remove() {},
        async query() {
          return { total: ids.length, hits: ids.map((id) => ({ id: id.toString(), path: '' })) };
        },
      };
      const original = registries.active.search;
      registries.active.search = driver;
      try {
        await fn();
      } finally {
        registries.active.search = original;
      }
    };

    const labelsOf = (ids: Map<string, Types.ObjectId>, hexes: Iterable<string>) => {
      const byHex = new Map([...ids.entries()].map(([label, id]) => [id.toString(), label]));
      return [...hexes]
        .map((hex) => byHex.get(hex))
        .filter((label): label is string => label !== undefined)
        .sort();
    };

    const expectSurfaceParity = async (rows: Fixture[]) => {
      const ids = await insertFixtures(rows);
      const expectedLive = rows
        .filter(([, , live]) => live)
        .map(([label]) => label)
        .sort();
      const expectedAny = rows
        .filter(([, , , any]) => any)
        .map(([label]) => label)
        .sort();
      const headers = authHeaders(token);
      const Page = crowi.model('Page');
      // Hydrated, as every production read hands them over: the evidence decided is the stored row's.
      const snapshots = await Promise.all([...ids.values()].map((id) => Page.findById(id).exec()));

      for (const authority of ['legacy', 'model'] as const) {
        setRequestAuthorityForTests(crowi, authority === 'model' ? { mode: 'model', version: 1 } : null);
        const answers: Record<string, string[]> = {};

        for (const lifecycle of ['live', 'any'] as const) {
          const point: string[] = [];
          for (const [label, id] of ids) {
            const row = snapshots.find((r) => r?._id.equals(id)) as never;
            if ((await authorizePageRead(crowi, row, actor._id, 'read', { lifecycle })) === 'allow') point.push(label);
          }
          answers[`point ${lifecycle}`] = point.sort();
          const batch = await authorizePagesRead(crowi, snapshots as never, actor._id, 'read', { lifecycle });
          answers[`batch ${lifecycle}`] = labelsOf(
            ids,
            [...batch.entries()].filter(([, decision]) => decision === 'allow').map(([hex]) => hex),
          );
          // The issued scope, turned into a Mongo condition by the shared leaf, selects the very same Pages as the point decisions.
          const scoped = { $and: [buildPageListReadFilter(await readPageListScope(crowi, actor._id, lifecycle)), { _id: { $in: [...ids.values()] } }] };
          answers[`scope ${lifecycle}`] = labelsOf(
            ids,
            (await Page.find(scoped).select('_id').lean()).map((row) => String(row._id)),
          );
          answers[`scope count ${lifecycle}`] = [String(await Page.countDocuments(scoped))];
        }

        const listed = await request(app).get('/api/pages/list').set(headers).query({ path: PREFIX, limit: 100 });
        answers['list live'] = labelsOf(
          ids,
          listed.body.pages.map((p: { _id: string }) => p._id),
        );
        answers['count live'] = [String(listed.body.total)];
        const trash = await request(app).get('/api/pages/list').set(headers).query({ path: PREFIX, limit: 100, include_deleted: true });
        answers['list any'] = labelsOf(
          ids,
          trash.body.pages.map((p: { _id: string }) => p._id),
        );
        answers['count any'] = [String(trash.body.total)];

        const auto = await request(app).get('/api/pages/autocomplete').set(headers).query({ q: TOKEN, limit: 25 });
        answers['autocomplete live'] = labelsOf(
          ids,
          auto.body.results.map((r: { id: string }) => r.id),
        );

        const children = await request(app).get('/api/pages/children').set(headers).query({ path: PREFIX });
        const segmentIds = children.body.children
          .filter((c: { isPage: boolean }) => c.isPage)
          .map((c: { path: string }) => ids.get(c.path.slice(PREFIX.length).replace(`${TOKEN}-`, '').replace(/\/$/, ''))?.toString());
        answers['sidebar live'] = labelsOf(ids, segmentIds);
        const tree = await request(app).get('/api/pages/children').set(headers).query({ path: '/' });
        const segment = tree.body.children.find((c: { path: string }) => c.path === PREFIX);
        answers['sidebar count live'] = [String(segment?.count ?? 0)];

        // The portal card of a listing at each fixture's own path, read at `any` like every portal lookup.
        const portal: string[] = [];
        for (const [label] of ids) {
          const res = await request(app)
            .get('/api/pages/list')
            .set(headers)
            .query({ path: `${PREFIX}${TOKEN}-${label}` });
          expect({ label, status: res.status }).toEqual({ label, status: 200 });
          if (res.body.portalPage !== null) portal.push(label);
        }
        answers['portal any'] = portal.sort();

        await withSearchDriver([...ids.values()], async () => {
          const found = await request(app).get('/api/search').set(headers).query({ q: TOKEN, limit: 100 });
          answers['search hits live'] = labelsOf(
            ids,
            found.body.data.map((hit: { pageId: string }) => hit.pageId),
          );
        });

        expect({ authority, answers }).toEqual({
          authority,
          answers: {
            'point live': expectedLive,
            'batch live': expectedLive,
            'point any': expectedAny,
            'batch any': expectedAny,
            'scope live': expectedLive,
            'scope any': expectedAny,
            'scope count live': [String(expectedLive.length)],
            'scope count any': [String(expectedAny.length)],
            'list live': expectedLive,
            'count live': [String(expectedLive.length)],
            'list any': expectedAny,
            'count any': [String(expectedAny.length)],
            'autocomplete live': expectedLive,
            'sidebar live': expectedLive,
            'sidebar count live': [String(expectedLive.length)],
            'portal any': expectedAny,
            'search hits live': expectedLive,
          },
        });
      }
    };

    /** The fixtures named by `labels`, next to a readable live and a readable trashed control. */
    const pick = (...labels: string[]): Fixture[] => fixtures().filter(([label]) => ['public', 'trashed', ...labels].includes(label));

    describe('answers the same set at point, batch, portal, list, count, returned search hits, autocomplete and sidebar, per lifecycle, in both authorities', () => {
      it('D-8 の共通fixture parityとlive/any別matrix、D-4(5)〜(15)の差分、返却ページのsearch hits・sidebar件数を含む一致', async () => {
        await expectSurfaceParity(fixtures());
      });
    });

    describe('N-1 のpoint/list/count/返却ページのsearch hits/autocomplete/sidebar、portal/history/backlink/bookmark/recent/presence、comment/revision404', () => {
      describe('N-1: keeps a private Page without a creator out of point, batch, list, count, returned search hits, autocomplete and sidebar, even for a listed actor', () => {
        it('N-1 のpoint/list/count/返却ページのsearch hits/autocomplete/sidebar、portal/history/backlink/bookmark/recent/presence、comment/revision404', async () => {
          await expectSurfaceParity([
            ...pick('creatorless-granted'),
            ['creatorless-null', { grant: 3, creator: null, grantedUsers: [actor._id] }, false, false],
            ['creatorless-invalid', { grant: 4, creator: 'not-an-object-id', grantedUsers: [actor._id] }, false, false],
            ['public-creatorless', { creator: UNSET }, true, true],
          ]);
        });
      });

      describe('N-1: a private Page without a creator stays out of bookmarks, recently viewed, backlink sources, history, comments and the portal, even for a listed actor', () => {
        it('N-1 のpoint/list/count/返却ページのsearch hits/autocomplete/sidebar、portal/history/backlink/bookmark/recent/presence、comment/revision404', async () => {
          const ids = await insertFixtures([
            ['target', {}, true, true],
            ['creatorless-granted', { grant: 2, creator: UNSET, grantedUsers: [actor._id] }, false, false],
            ['restricted-granted', { grant: 2, grantedUsers: [actor._id] }, true, true],
          ]);
          const target = ids.get('target') as Types.ObjectId;
          const creatorless = ids.get('creatorless-granted') as Types.ObjectId;
          const granted = ids.get('restricted-granted') as Types.ObjectId;
          const headers = authHeaders(token);
          const Bookmark = crowi.model('Bookmark');
          const Backlink = crowi.model('Backlink');
          const sources = [creatorless, granted];

          try {
            for (const authority of ['legacy', 'model'] as const) {
              setRequestAuthorityForTests(crowi, authority === 'model' ? { mode: 'model', version: 1 } : null);
              await Bookmark.collection.deleteMany({ user: actor._id });
              await Backlink.collection.deleteMany({ page: target });
              for (const [n, page] of sources.entries()) {
                await Bookmark.collection.insertOne({ page, user: actor._id, createdAt: new Date(Date.UTC(2030, 0, 1) + n * 1000) });
                const fromPage = (await collectionOf('pages').findOne({ _id: page })) as { revision: Types.ObjectId };
                await Backlink.collection.insertOne({
                  page: target,
                  fromPage: page,
                  fromRevision: fromPage.revision,
                  updatedAt: new Date(Date.UTC(2030, 0, 1) + n * 1000),
                });
              }

              // Every HTTP bookmark list is public-only; the populate those lists share, without that product filter,
              // is where a private Page is decided.
              const stored = await Bookmark.find({ user: actor._id }).exec();
              const populated = await Bookmark.populatePage(stored, actor as never);
              const bookmarked = populated.map((bookmark) => String((bookmark.page as { _id: Types.ObjectId })._id));

              // The formal list entry points answer the readable public Pages only, and the compatibility statics keep
              // their old shape for a plugin still calling them. The newest row is the public `target`.
              await Bookmark.collection.insertOne({ page: target, user: actor._id, createdAt: new Date(Date.UTC(2030, 0, 1) + 10_000) });
              const mine = await request(app).get('/api/bookmarks/me').set(headers);
              const username = (await collectionOf('users').findOne({ _id: actor._id })) as { username: string };
              const others = await request(app).get(`/api/user/${username.username}/bookmarks`).set(headers);
              const listedIds = (body: { bookmarks: { page: { _id: string } }[] }) => body.bookmarks.map((b) => b.page._id);
              const compat = await Bookmark.findByUserId(actor._id, { limit: 10, offset: 0 }, actor as never);
              const compatUser = await Bookmark.findByUser(actor, { requestUser: actor, populatePage: true });
              expect({
                authority,
                mine: listedIds(mine.body),
                others: listedIds(others.body),
                compatTotal: compat.meta.total,
                compat: compat.data.map((bookmark) => String((bookmark.page as { _id: Types.ObjectId })._id)),
                compatUser: compatUser.map((bookmark) => String((bookmark.page as { _id: Types.ObjectId })._id)),
              }).toEqual({
                authority,
                mine: [String(target)],
                others: [String(target)],
                compatTotal: 3,
                compat: [String(target)],
                compatUser: [String(target), String(granted)],
              });
              await expect(Bookmark.findByUser(actor, { populatePage: true })).rejects.toThrow('populatePage requires requestUser');
              await Bookmark.collection.deleteMany({ page: target, user: actor._id });

              const lru = jest.spyOn(crowi.lru, 'get').mockResolvedValueOnce(sources.map(String));
              const recent = await request(app).get('/api/me/recently-viewed-pages').set(headers);
              lru.mockRestore();

              const backlinks = await request(app).get('/api/backlinks').set(headers).query({ page_id: target.toString(), limit: 10 });
              const portal = await request(app)
                .get('/api/pages/list')
                .set(headers)
                .query({ path: `${PREFIX}${TOKEN}-creatorless-granted` });

              expect({
                authority,
                bookmarks: bookmarked,
                recent: recent.body.pages.map((p: { _id: string }) => p._id),
                backlinkSources: backlinks.body.backlinks.map((b: { fromPage: { _id: string } }) => b.fromPage._id),
                history: (await request(app).get(`/api/pages/${creatorless}/history`).set(headers)).status,
                comments: (await request(app).get('/api/comments').set(headers).query({ page_id: creatorless.toString() })).status,
                portalPage: portal.body.portalPage,
              }).toEqual({
                authority,
                bookmarks: [String(granted)],
                recent: [String(granted)],
                backlinkSources: [String(granted)],
                history: 404,
                comments: 404,
                portalPage: null,
              });
            }
          } finally {
            await Bookmark.collection.deleteMany({ user: actor._id });
            await Backlink.collection.deleteMany({ page: target });
          }
        });
      });
    });

    describe('keeps a row with an unknown or malformed status out of every surface', () => {
      it('D-8 のstatus不正行が返却ページのヒット・候補・Page一覧/count/sidebar件数に残らない（検索totalは対象外）', async () => {
        await expectSurfaceParity([
          ...pick('status-invalid'),
          ['status-number', { status: 7 }, false, false],
          ['status-array', { status: ['published'] }, false, false],
          ['status-object', { status: { value: 'published' } }, false, false],
        ]);
      });
    });

    describe('keeps every valid grant stored as Int32, Double or Int64 and drops Decimal128 and every other malformed grant', () => {
      it('D-8/N-3のInt32/Double/Int64の有効grantとDecimal128・その他不正grantをnative投入し、point/batch/find/count一致、有効行は返却ページのヒット・候補・Page一覧/count/sidebar件数に残り不正行は残らない（検索totalは対象外）', async () => {
        await expectSurfaceParity([
          ...pick('grant-decimal', 'grant-int64', 'grant-int32', 'grant-double'),
          ['grant-string', { grant: '1' }, false, false],
          ['grant-zero', { grant: 0 }, false, false],
          ['grant-out-of-range', { grant: 5 }, false, false],
          ['grant-boolean', { grant: true }, false, false],
        ]);
      });
    });

    describe('keeps a row with a malformed reference out of every surface', () => {
      it('D-8 のreference不正行が返却ページのヒット・候補・Page一覧/count/sidebar件数に残らない（検索totalは対象外）', async () => {
        await expectSurfaceParity([
          ...pick('reference-invalid', 'reference-wrapped'),
          ['granted-users-mixed', { grant: 2, grantedUsers: [actor._id, 'not-an-object-id'] }, false, false],
          ['granted-users-scalar', { grant: 2, grantedUsers: actor._id }, false, false],
          ['redirect-invalid', { redirectTo: 7 }, false, false],
        ]);
      });
    });

    describe('keeps every valid generation stored as Int32, Double or Int64 and drops Decimal128 and every other malformed policy field', () => {
      it('D-8/N-5のInt32/Double/Int64の有効generationとDecimal128・その他policy fields不正行をnative投入し、point/batch/find/count一致、有効行は返却ページのヒット・候補・Page一覧/count/sidebar件数に残り不正行は残らない（検索totalは対象外）', async () => {
        await expectSurfaceParity([
          ...pick('generation-invalid', 'generation-int64', 'generation-int32', 'generation-double', 'generation-decimal'),
          ['generation-fraction', { accessGeneration: 1.5 }, false, false],
          ['generation-string', { accessGeneration: '1' }, false, false],
          ['policy-invalid', { effectiveAccessPolicyId: 'not-an-object-id' }, false, false],
          ['marker-invalid', { accessPolicyTransition: 'pending' }, false, false],
        ]);
      });
    });

    describe('D-4(3): a marked Page is not found at every point route when granted, stays a 403 when not, and is seen only by a re-entry', () => {
      it('D-4(3) の各surface、marked/forbiddenのD-3写像、P-3再入例外', async () => {
        const marker = { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} };
        const ids = await insertFixtures([
          ['marked', { accessPolicyTransition: marker }, false, false],
          ['marked-forbidden', { accessPolicyTransition: marker, grant: 4 }, false, false],
        ]);
        const headers = authHeaders(token);
        const marked = ids.get('marked') as Types.ObjectId;
        const forbidden = ids.get('marked-forbidden') as Types.ObjectId;

        expect((await request(app).get('/api/pages').set(headers).query({ page_id: marked.toString() })).status).toBe(404);
        expect(
          (
            await request(app)
              .get('/api/pages')
              .set(headers)
              .query({ path: `${PREFIX}${TOKEN}-marked` })
          ).status,
        ).toBe(404);
        expect((await request(app).get('/api/pages').set(headers).query({ page_id: forbidden.toString() })).status).toBe(403);
        expect((await request(app).get('/api/backlinks').set(headers).query({ page_id: marked.toString() })).status).toBe(404);
        expect((await request(app).get('/api/comments').set(headers).query({ page_id: marked.toString() })).status).toBe(404);

        const Page = crowi.model('Page');
        expect((await Page.findPageByIdForReentry(marked, actor))?._id.equals(marked)).toBe(true);
        await expect(Page.findPageByIdForReentry(forbidden, actor)).rejects.toThrow('Page is not granted for the user');
      });
    });

    describe('N-7のraw adapterと実routeの認可一致、R-1の依存方向、R-4の認可追加query0', () => {
      describe('N-7: a route decides on the raw row exactly as the raw adapter does, however the document is cast', () => {
        it('N-7のraw adapterと実routeの認可一致、R-1の依存方向、R-4の認可追加query0', async () => {
          const ids = await insertFixtures([
            ['string-grant', { grant: '2', grantedUsers: [actor._id] }, false, false],
            ['single-granted-user', { grant: 2, grantedUsers: actor._id }, false, false],
          ]);
          const headers = authHeaders(token);
          for (const [label, id] of ids) {
            const raw = (await collectionOf('pages').findOne({ _id: id })) as never;
            expect({ label, adapter: await authorizePageRead(crowi, raw, actor._id) }).toEqual({ label, adapter: 'deny-hidden' });
            const res = await request(app).get('/api/pages').set(headers).query({ page_id: id.toString() });
            expect({ label, route: res.status }).toEqual({ label, route: 404 });
          }
        });
      });

      describe('R-4: a legacy read-level point, batch and viewer add no authorization query, even on hydrated documents', () => {
        it('N-7のraw adapterと実routeの認可一致、R-1の依存方向、R-4の認可追加query0', async () => {
          const ids = await insertFixtures([['public', {}, true, true]]);
          const hydrated = await crowi.model('Page').findById(ids.get('public')).exec();
          const queries = captureQueries();
          const native = captureNativeCalls(['find', 'findOne', 'aggregate', 'countDocuments']);
          await authorizePageRead(crowi, hydrated, actor._id);
          await authorizePagesRead(crowi, [hydrated], actor._id, 'read', { lifecycle: 'any' });
          await readViewer(crowi, actor._id, 'read', { lifecycle: 'any' });
          queries.restore();
          native.restore();
          expect(queries.records).toEqual([]);
          expect(native.calls).toEqual([]);
        });
      });
    });
  });

  describe('changes no route but the page listing, which gains only the required boolean portalPathOccupied', () => {
    type OpenApiDocument = { paths: Record<string, Record<string, unknown>>; components?: { schemas?: Record<string, unknown> } };

    /** The document the route definitions themselves describe, built the way the OpenAPI generator builds it. */
    const documentFromRoutes = (): OpenApiDocument => {
      const spec = new OpenAPIHono();
      for (const [name, group] of Object.entries(contract)) {
        if (!name.endsWith('Routes') || group === null || typeof group !== 'object') continue;
        for (const route of Object.values(group)) spec.openapi(route as never, (c) => c.json({} as never, 200));
      }
      // The round trip drops the hook functions a few routes leak into the document.
      return JSON.parse(JSON.stringify(spec.getOpenAPI31Document({ openapi: '3.1.0', info: { title: 'Crowi API', version: '0' } })));
    };

    const canonical = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(canonical);
      if (value === null || typeof value !== 'object') return value;
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
      );
    };

    /** Inline every component a route refers to, so a change behind a `$ref` changes the route. */
    const dereference = (value: unknown, schemas: Record<string, unknown>, seen: readonly string[] = []): unknown => {
      if (Array.isArray(value)) return value.map((item) => dereference(item, schemas, seen));
      if (value === null || typeof value !== 'object') return value;
      const ref = (value as { $ref?: unknown }).$ref;
      if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
        const name = ref.slice('#/components/schemas/'.length);
        return seen.includes(name) ? { $recursiveRef: name } : dereference(schemas[name], schemas, [...seen, name]);
      }
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, dereference(item, schemas, seen)]));
    };

    const operationsOf = (document: OpenApiDocument): Map<string, Record<string, unknown>> => {
      const schemas = document.components?.schemas ?? {};
      const operations = new Map<string, Record<string, unknown>>();
      for (const [route, methods] of Object.entries(document.paths)) {
        for (const [method, operation] of Object.entries(methods)) {
          operations.set(`${method.toUpperCase()} ${route}`, dereference(operation, schemas) as Record<string, unknown>);
        }
      }
      return operations;
    };

    const digestOf = (operation: unknown): string =>
      createHash('sha256')
        .update(JSON.stringify(canonical(operation)))
        .digest('hex');

    type ObjectSchema = { properties: Record<string, unknown>; required: string[] };
    const listingSchemaOf = (operation: Record<string, unknown>): ObjectSchema =>
      (operation as { responses: Record<string, { content: Record<string, { schema: ObjectSchema }> }> }).responses['200'].content['application/json'].schema;

    // Every route as it stood before the read surfaces were unified, keyed `METHOD path`: the sha256 of the canonical,
    // dereferenced operation `documentFromRoutes()` builds for it. A later change that means to alter one of these
    // routes takes the `current` digest the failure below reports into this file.
    const baseline: Record<string, string> = JSON.parse(fs.readFileSync(path.join(__dirname, '__fixtures__/read-surfaces-http-contract.json'), 'utf8'));

    it('P-1のHTTP契約非変更と、全HTTP差分がD-4(6)の占有field追加だけであることを確認', () => {
      const operations = operationsOf(documentFromRoutes());

      const listing = structuredClone(operations.get('GET /pages/list') as Record<string, unknown>);
      const schema = listingSchemaOf(listing);
      expect({ occupied: schema.properties.portalPathOccupied, required: schema.required.includes('portalPathOccupied') }).toEqual({
        occupied: { type: 'boolean' },
        required: true,
      });
      delete schema.properties.portalPathOccupied;
      schema.required = schema.required.filter((field) => field !== 'portalPathOccupied');
      operations.set('GET /pages/list', listing);

      const drifted = Object.entries(baseline)
        .map(([route, digest]) => ({ route, baseline: digest, current: operations.has(route) ? digestOf(operations.get(route)) : null }))
        .filter((entry) => entry.current !== entry.baseline);
      expect(drifted).toEqual([]);

      const carryingField = [...operations].filter(([, operation]) => JSON.stringify(operation).includes('portalPathOccupied')).map(([route]) => route);
      expect(carryingField).toEqual([]);
    });
  });
});

describe('modelではgrant409、linkClaimant資格はpolicy、creator/admin単独非許可、READ/COMMENT/EDIT/MANAGE各面', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const cutover = require('src/test/cutover-fixtures') as typeof import('src/test/cutover-fixtures');
  const helpers = require('src/test/page-write-helpers') as typeof import('src/test/page-write-helpers');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const PREFIX = '/ac14-model-surfaces/';
  type Seeded = Awaited<ReturnType<typeof createTestUser>>;
  let creator: Seeded;
  let reader: Seeded;
  let commenter: Seeded;
  let editor: Seeded;
  let manager: Seeded;
  let admin: Seeded;
  let stranger: Seeded;

  beforeAll(async () => {
    const seed = (name: string, extra: { admin?: boolean } = {}) =>
      createTestUser({ name: `Ac14 ${name}`, username: `ac14Model${name}`, email: `ac14-model-${name.toLowerCase()}@example.com`, ...extra });
    creator = await seed('Creator');
    reader = await seed('Reader');
    commenter = await seed('Commenter');
    editor = await seed('Editor');
    manager = await seed('Manager');
    admin = await seed('Admin', { admin: true });
    stranger = await seed('Stranger');
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await helpers.resetArmsForTest();
    await collectionOf('pages').deleteMany({ path: { $regex: `^${PREFIX}` } });
    await collectionOf('userauthorizationstates').deleteMany({});
    await resetNonRootPolicies();
  });

  /** A Page the creator made, under its own policy: the creator is in none of the bindings unless listed. */
  const anchored = async (label: string, grant: number, bindings: Parameters<typeof publishPolicy>[1]) => {
    const page = await hierarchy.readyPage(`${PREFIX}${label}`, creator.user, { grant });
    const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: page._id });
    await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: page.path } });
    return { id: String(page._id), revision: String(page.revision) };
  };

  // Every arm is on under the model authority, as the cutover requires.
  const asModel = async <T>(fn: () => Promise<T>) => {
    await helpers.enableArmsForTest('model-authority');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    return cutover.withCutoverSnapshot(crowi, { mode: 'model' }, fn);
  };

  it('answers each surface by the level the policy grants, never by being the creator or an administrator, and refuses the legacy grant API', async () => {
    const page = await anchored('levels', 2, [
      binding('user', reader.user._id, 'read'),
      binding('user', commenter.user._id, 'comment'),
      binding('user', editor.user._id, 'edit'),
      binding('user', manager.user._id, 'manage'),
    ]);
    await asModel(async () => {
      const readPage = (token: string) => request(app).get('/api/pages').query({ page_id: page.id }).set(authHeaders(token));
      const comment = (token: string) =>
        request(app).post('/api/comments').set(authHeaders(token)).send({ page_id: page.id, revision_id: page.revision, comment: 'c' });
      const update = (token: string) =>
        request(app)
          .put('/api/pages')
          .set(authHeaders(token))
          .send({ page_id: page.id, revision_id: page.revision, body: `edited ${token.slice(-6)}` });
      const policy = (token: string) => request(app).get(`/api/pages/${page.id}/access/policy`).set(authHeaders(token));
      const affected = (token: string) => request(app).get(`/api/pages/${page.id}/access/affected`).set(authHeaders(token));

      for (const user of [creator, admin, stranger]) {
        expect([403, 404]).toContain((await readPage(user.accessToken)).status);
      }
      expect((await readPage(reader.accessToken)).status).toBe(200);
      expect([403, 404]).toContain((await comment(reader.accessToken)).status);
      expect([200, 201]).toContain((await comment(commenter.accessToken)).status);
      expect([403, 404]).toContain((await update(commenter.accessToken)).status);
      expect((await policy(stranger.accessToken)).status).toBe(404);
      expect((await policy(reader.accessToken)).status).toBe(200);
      expect([403, 404]).toContain((await affected(editor.accessToken)).status);
      expect((await affected(manager.accessToken)).status).toBe(200);
      expect((await update(editor.accessToken)).status).toBe(200);

      // The legacy grant API answers 409 to everyone, a manager included.
      const grant = await request(app).put('/api/pages/grant').set(authHeaders(manager.accessToken)).send({ page_id: page.id, grant: 4 });
      expect({ status: grant.status, code: grant.body.error?.code }).toEqual({ status: 409, code: 'AUTHORIZATION_FROZEN' });
    });
  });

  it('lets a link holder claim only where the policy names link claimants, whatever the legacy grant says', async () => {
    const open = await anchored('claim-open', 4, [binding('user', creator.user._id, 'manage'), binding('linkClaimant', '*', 'edit')]);
    const closed = await anchored('claim-closed', 2, [binding('user', creator.user._id, 'manage')]);
    await asModel(async () => {
      const claim = async (pageId: string) =>
        request(app)
          .post('/api/pages/link-access')
          .set(authHeaders(stranger.accessToken))
          .send({ page_id: pageId, access: await accessKeyFor(crowi, pageId) });
      const granted = await claim(open.id);
      expect({ status: granted.status, granted: granted.body.granted }).toEqual({ status: 200, granted: true });
      expect((await request(app).get('/api/pages').query({ page_id: open.id }).set(authHeaders(stranger.accessToken))).status).toBe(200);
      const refused = await claim(closed.id);
      expect(refused.status).not.toBe(200);
      expect((await request(app).get('/api/pages').query({ page_id: closed.id }).set(authHeaders(stranger.accessToken))).status).not.toBe(200);
    });
  });
});
