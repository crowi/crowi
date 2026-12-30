import { faker } from '@faker-js/faker';
import mongoose from 'mongoose';
import { ArtifactInternalError } from 'src/artifact/ingest';
import { metadataToRevisionMeta } from 'src/models/revision';
import { runCoreMetadata } from 'src/renderer/pipeline';
import { metadataToRevisionMeta as sharedMetadataToRevisionMeta } from 'src/renderer/revision-meta';
import { PageContentTypeConflictError } from 'src/service/page-body-write';
import { prepared, revisionDecision } from 'src/test/import-body-input';
import { crowi, Fixture, randomUsername } from 'src/test/setup';

describe('Revision (RFC-0003 collab fields)', () => {
  let Revision;
  let Page;
  let user;

  beforeAll(async () => {
    Revision = crowi.model('Revision');
    Page = crowi.model('Page');

    const users = await Fixture.generate('User', [{ name: faker.person.fullName(), username: randomUsername(), email: faker.internet.email() }]);
    user = users[0];
  });

  test('re-exports the shared meta projection under the same name', () => {
    expect(metadataToRevisionMeta).toBe(sharedMetadataToRevisionMeta);
  });

  describe('v1.x backward compat', () => {
    test('reads a revision written without the RFC-0003 fields as undefined', async () => {
      // Simulate a v1.x revision: only the historical fields are set.
      // The Phase 1 schema additions must default to undefined so the
      // read path can distinguish "predates RFC-0003" from "explicit
      // empty" (matters for `contributors` — undefined vs []).
      const doc = await Revision.create({
        path: '/legacy/page',
        body: 'legacy body',
        format: 'markdown',
        author: user._id,
        createdAt: new Date(),
      });
      const fetched = await Revision.findById(doc._id).lean();
      expect(fetched.parentRevisionId).toBeUndefined();
      // RFC-0008 Phase 6: `type` now carries `default: 'snapshot'`, so a
      // newly written revision that omits `type` lands as 'snapshot' (the
      // write source is intentionally closed). The other RFC-0003 fields
      // keep their `default: undefined` so the read path can still
      // distinguish "predates RFC-0003" from "explicit empty".
      expect(fetched.type).toBe('snapshot');
      expect(fetched.yjsUpdate).toBeUndefined();
      expect(fetched.savedBy).toBeUndefined();
      expect(fetched.contributors).toBeUndefined();
      expect(fetched.message).toBeUndefined();
    });
  });

  describe('record order and unknown dates', () => {
    test('keeps both earlier page indexes beside the record-order one, none unique or partial', async () => {
      await Revision.init();
      const indexes = await mongoose.connection.collection('revisions').listIndexes().toArray();
      for (const key of [
        { page: 1, createdAt: -1, _id: -1 },
        { page: 1, historySequence: -1, _id: -1 },
        { page: 1, historySequence: -1, createdAt: -1, _id: -1 },
      ]) {
        const index = indexes.find((candidate) => JSON.stringify(candidate.key) === JSON.stringify(key));
        expect({ key, found: index !== undefined }).toEqual({ key, found: true });
        expect(index?.unique).toBeFalsy();
        expect(index?.partialFilterExpression).toBeUndefined();
      }
    });

    test('stores dateKnown only when false', async () => {
      const save = async (dateKnown?: boolean) => {
        const doc = await Revision.create({ path: '/date-known/page', body: 'b', author: user._id, ...(dateKnown === undefined ? {} : { dateKnown }) });
        return mongoose.connection.collection('revisions').findOne({ _id: doc._id });
      };
      expect((await save(false))?.dateKnown).toBe(false);
      expect(await save(true)).not.toHaveProperty('dateKnown');
      expect(await save()).not.toHaveProperty('dateKnown');
    });
  });

  describe('snapshot revision', () => {
    test('persists a snapshot-type revision with savedBy + contributors', async () => {
      const contributorIds = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
      const doc = await Revision.create({
        path: '/snapshot/page',
        body: 'snapshot body',
        format: 'markdown',
        author: user._id,
        type: 'snapshot',
        savedBy: user._id,
        contributors: contributorIds,
        message: 'initial save',
        createdAt: new Date(),
      });
      const fetched = await Revision.findById(doc._id).lean();
      expect(fetched.type).toBe('snapshot');
      expect(fetched.savedBy.toString()).toBe(user._id.toString());
      expect(fetched.contributors.map((id) => id.toString())).toEqual(contributorIds.map((id) => id.toString()));
      expect(fetched.message).toBe('initial save');
    });
  });

  describe('incremental revision', () => {
    test('persists an incremental revision with yjsUpdate + parentRevisionId', async () => {
      const parent = await Revision.create({
        path: '/incremental/page',
        body: 'parent',
        author: user._id,
        type: 'snapshot',
      });
      const updateBytes = Buffer.from([0x10, 0x20, 0x30]);
      const doc = await Revision.create({
        path: '/incremental/page',
        body: 'parent + delta', // current body snapshot for read fallback
        author: user._id,
        parentRevisionId: parent._id,
        type: 'incremental',
        yjsUpdate: updateBytes,
        savedBy: user._id,
        contributors: [user._id],
      });
      const fetched = await Revision.findById(doc._id);
      expect(fetched.type).toBe('incremental');
      expect(fetched.parentRevisionId?.toString()).toBe(parent._id.toString());
      const asBuffer = Buffer.isBuffer(fetched.yjsUpdate) ? fetched.yjsUpdate : Buffer.from((fetched.yjsUpdate as any).buffer);
      expect(asBuffer.equals(updateBytes)).toBe(true);
    });

    test('rejects type values outside the snapshot/incremental enum', async () => {
      await expect(
        Revision.create({
          path: '/invalid/page',
          body: 'x',
          author: user._id,
          type: 'rogue',
        }),
      ).rejects.toThrow(/`rogue` is not a valid enum value for path `type`/);
    });
  });

  describe('an imported body saved the ordinary way', () => {
    test.each([
      [
        'a rewritten body',
        '## Title\n\n[x](/old) [[/old|w]] @someone\n\n```ts\nconst a = 1;\n```\n\n[rel](./sibling)\n',
        { '/old': { page: '/imports/guide' }, someone: { person: 'alice' }, './sibling': 'inert' as const },
        [],
      ],
      ['a body kept as its original text', '# t\r\n[x](/old)', { '/old': 'inert' as const }, ['original-body' as const]],
    ])('has the same metadata for %s', async (_name, body, targets, subjects) => {
      const imported = await prepared(body, { targets, decisions: subjects.map((subject) => revisionDecision(subject, body)) });
      const page = new Page();
      page.path = imported.path;
      const saved = await Revision.prepareRevision(page, imported.body, user);

      expect(metadataToRevisionMeta(runCoreMetadata(imported.body))).toEqual(imported.meta);
      for (const field of ['toc', 'wikiLinks', 'mentions', 'codeBlockLanguages', 'rawSpaceLinks', 'relativeLinks'] as const) {
        expect(JSON.parse(JSON.stringify(saved.meta[field]))).toEqual(imported.meta[field]);
      }
    });
  });

  describe('prepareRevision options (Phase 5 collab fields)', () => {
    // Build a minimal page-shaped object that satisfies the
    // `prepareRevision(pageData, body, user, opts)` signature. We don't
    // need a persisted Page document — `prepareRevision` only reads
    // `pageData.path`, runs the renderer, and assigns to a fresh
    // unsaved Revision instance.
    async function seedPage(pathSuffix: string) {
      // The Page model auto-validates `grant` so use the same shape as
      // Page.createPage callers. We never save the returned page.
      return await Page.create({
        path: `/prepare-revision-${pathSuffix}-${Date.now()}`,
        creator: user._id,
        lastUpdateUser: user._id,
        grant: 1,
        status: 'published',
        grantedUsers: [user._id],
      });
    }

    test('omitting options leaves the collab fields undefined but stamps type via the schema default (v1.x callsite compat)', async () => {
      const page = await seedPage('compat');
      const rev = await Revision.prepareRevision(page, 'body', user);
      expect(rev.savedBy).toBeUndefined();
      expect(rev.contributors).toBeUndefined();
      expect(rev.message).toBeUndefined();
      // RFC-0008 Phase 6: HTTP API saves (prepareRevision with no explicit
      // `type`) now get `type='snapshot'` from the schema default — Mongoose
      // applies it on `new Revision()` construction. This closes the write
      // source so the `revisions-schema-unify` boot migration never re-pends.
      expect(rev.type).toBe('snapshot');
      expect(rev.parentRevisionId).toBeUndefined();
      // Existing format default still kicks in.
      expect(rev.format).toBe('markdown');
    });

    test('passing options.savedBy assigns the trigger user', async () => {
      const page = await seedPage('savedby');
      const otherUserId = new mongoose.Types.ObjectId();
      const rev = await Revision.prepareRevision(page, 'b', user, { savedBy: otherUserId });
      expect(rev.savedBy?.toString()).toBe(otherUserId.toString());
      // author still tracks the historical "owns the row" semantics —
      // savedBy is a *separate* pointer.
      expect(rev.author.toString()).toBe(user._id.toString());
    });

    test('passing options.contributors assigns the awareness participants', async () => {
      const page = await seedPage('contrib');
      const contributorIds = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
      const rev = await Revision.prepareRevision(page, 'b', user, { contributors: contributorIds });
      expect(rev.contributors?.map((id) => id.toString())).toEqual(contributorIds.map((id) => id.toString()));
    });

    test('passing options.message / type / parentRevisionId assigns them verbatim', async () => {
      const page = await seedPage('meta');
      const parentRevisionId = new mongoose.Types.ObjectId();
      const rev = await Revision.prepareRevision(page, 'b', user, {
        message: 'first checkpoint',
        type: 'snapshot',
        parentRevisionId,
      });
      expect(rev.message).toBe('first checkpoint');
      expect(rev.type).toBe('snapshot');
      expect(rev.parentRevisionId?.toString()).toBe(parentRevisionId.toString());
    });

    test('parentRevisionId: null is forwarded verbatim (explicit "no parent")', async () => {
      const page = await seedPage('parent-null');
      const rev = await Revision.prepareRevision(page, 'b', user, { parentRevisionId: null });
      // `null` ≠ `undefined` here: it signals "explicitly first
      // snapshot" so the read path can branch on it.
      expect(rev.parentRevisionId).toBeNull();
    });

    test('renderer metadata is still stamped under the new options shape', async () => {
      // Sanity check that we didn't accidentally bypass the renderer
      // pipeline by extending the options surface.
      const page = await seedPage('renderer-still-runs');
      const rev = await Revision.prepareRevision(page, '# Heading\n\nbody', user, { savedBy: user._id });
      expect(rev.rendererVersion).toBeDefined();
      expect(rev.meta).toBeDefined();
      // The unified pipeline produced a TOC entry from the H1 header.
      expect(rev.meta?.toc?.[0]?.text).toBe('Heading');
    });

    // feature-backlink-raw-space-metadata AC#2 — `PipelineMetadata.rawSpaceLinks`
    // (populated by `renderer/core/raw-space-links.ts`) must survive the full
    // `runRender` -> `metadataToRevisionMeta` -> `revision.meta` persistence
    // round-trip. This is what `Backlink.createBySavedPage` reads directly
    // off the just-saved revision (see backlink.test.ts's matching coverage).
    test('a raw-space recovered link destination is persisted onto revision.meta.rawSpaceLinks, verbatim (not decoded)', async () => {
      const page = await seedPage('raw-space-meta');
      const rev = await Revision.prepareRevision(page, '[label](/raw space+doc#frag)', user);
      expect(rev.meta?.rawSpaceLinks).toEqual(['/raw space+doc#frag']);
    });

    test('a body with no raw-space link persists an empty rawSpaceLinks array (not undefined)', async () => {
      const page = await seedPage('raw-space-meta-empty');
      const rev = await Revision.prepareRevision(page, 'plain body, no raw-space links.', user);
      expect(rev.meta?.rawSpaceLinks).toEqual([]);
    });

    // The data import builds `revision.meta` with `runCoreMetadata`; it has to
    // match what a normal save persists.
    test('runCoreMetadata yields the same meta as a normal save', async () => {
      const page = await seedPage('core-metadata');
      const body = [
        '---\ntitle: t\n---',
        '# Dup',
        '# Dup',
        '## 日本語の見出し',
        '## Smile :smile:',
        `@${user.username} and @nobody_known_here`,
        'first line\nsecond line<br>third',
        '```ts\nconst a = 1;\n```',
        '```python\na = 1\n```',
        '[[/wiki/target]] [[./child|label]]',
        '[raw](/raw space+doc#frag)',
        '[rel](./sibling) [up](../up?q=1)',
        '> [!NOTE]\n> note',
        '![img](./image.png){width=60%}',
      ].join('\n\n');

      for (const source of [body, '']) {
        const rev = await Revision.prepareRevision(page, source, user);
        expect(rev.toObject().meta).toEqual(metadataToRevisionMeta(runCoreMetadata(source)));
      }
      const meta = metadataToRevisionMeta(runCoreMetadata(body));
      for (const values of Object.values(meta)) expect(values).not.toHaveLength(0);
      expect(meta.mentions.map((mention) => mention.username)).toContain('nobody_known_here');
    });

    test('a link card with a relative destination is listed in relativeLinks only by runCoreMetadata', async () => {
      const page = await seedPage('core-metadata-card');
      const rev = await Revision.prepareRevision(page, '@[card](./relative)', user);

      expect(rev.toObject().meta?.relativeLinks).toEqual([]);
      expect(runCoreMetadata('@[card](./relative)').relativeLinks).toEqual(['./relative']);
    });

    // feature-plugin-renderer-mermaid spec §6 — `Renderer.runRender`'s
    // `options.actor` is now required (admission control needs an
    // end-to-end actor identity). `prepareRevision` builds it from the
    // SAVING user (the `user` param, third positional arg — not
    // `options.savedBy`, which only overrides the `Revision.savedBy`
    // pointer). `crowi.getRenderer()` returns a stable singleton, so
    // spying on its `runRender` method directly observes the real call
    // `prepareRevision` (`packages/api/src/models/revision.ts:341-347`) makes.
    test('passes actor: { kind: "user", userId } — the saving user, not options.savedBy — to runRender', async () => {
      const page = await seedPage('actor-wiring');
      const otherUserId = new mongoose.Types.ObjectId();
      const renderer = crowi.getRenderer();
      const spy = jest.spyOn(renderer, 'runRender');
      try {
        await Revision.prepareRevision(page, '# Heading\n\nbody', user, { savedBy: otherUserId });
        expect(spy).toHaveBeenCalled();
        const [, options] = spy.mock.calls[0] ?? [];
        expect(options?.actor).toEqual({ kind: 'user', userId: user._id.toString() });
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('RFC-0020 §1 — content type discriminator', () => {
    async function seedPage(pathSuffix: string) {
      return await Page.create({
        path: `/artifact-storage-${pathSuffix}-${Date.now()}`,
        creator: user._id,
        lastUpdateUser: user._id,
        grant: 1,
        status: 'published',
        grantedUsers: [user._id],
      });
    }

    test('AC-SC-1: contentType is an optional enum — a raw document written without it reads back as undefined', async () => {
      const doc = await Revision.create({
        path: '/artifact-storage/legacy',
        body: 'legacy body',
        format: 'markdown',
        author: user._id,
        createdAt: new Date(),
      });
      const fetched = await Revision.findById(doc._id).lean();
      expect(fetched.contentType).toBeUndefined();
    });

    test('AC-SC-1: contentType persists a valid enum value verbatim', async () => {
      const doc = await Revision.create({
        path: '/artifact-storage/explicit',
        body: '<html></html>',
        format: 'markdown',
        author: user._id,
        contentType: 'artifact',
        createdAt: new Date(),
      });
      const fetched = await Revision.findById(doc._id).lean();
      expect(fetched.contentType).toBe('artifact');
    });

    test('AC-SC-1: rejects a contentType value outside the markdown/artifact enum', async () => {
      await expect(
        Revision.create({
          path: '/artifact-storage/invalid',
          body: 'x',
          author: user._id,
          contentType: 'rogue',
        }),
      ).rejects.toThrow(/`rogue` is not a valid enum value for path `contentType`/);
    });

    test('AC-SC-2: Markdown prepareRevision keeps the existing derived fields (renderer runs)', async () => {
      const page = await seedPage('markdown-derived');
      const rev = await Revision.prepareRevision(page, '# Heading\n\nbody', user, { contentType: 'markdown' });
      expect(rev.contentType).toBe('markdown');
      expect(rev.rendererVersion).toBeDefined();
      expect(rev.meta).toBeDefined();
      expect(rev.meta?.toc?.[0]?.text).toBe('Heading');
    });

    test('AC-SC-2: artifact prepareRevision skips the renderer/metadata/AST-budget pipeline entirely', async () => {
      const page = await seedPage('artifact-skip-renderer');
      const renderer = crowi.getRenderer();
      const spy = jest.spyOn(renderer, 'runRender');
      try {
        const body = '<html><body>hi</body></html>';
        const rev = await Revision.prepareRevision(page, body, user, { contentType: 'artifact', artifactPreWrite: { ok: true, body } });
        expect(spy).not.toHaveBeenCalled();
        expect(rev.contentType).toBe('artifact');
        expect(rev.body).toBe('<html><body>hi</body></html>');
        expect(rev.meta).toBeUndefined();
        expect(rev.renderedAst).toBeUndefined();
        expect(rev.rendererVersion).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    });

    test('AC-SC-2: artifact prepareRevision still stamps the page ref and RFC-0003 collab options like Markdown does', async () => {
      const page = await seedPage('artifact-collab-fields');
      const contributorIds = [new mongoose.Types.ObjectId()];
      const parentRevisionId = new mongoose.Types.ObjectId();
      const rev = await Revision.prepareRevision(page, '<html></html>', user, {
        contentType: 'artifact',
        artifactPreWrite: { ok: true, body: '<html></html>' },
        savedBy: user._id,
        contributors: contributorIds,
        message: 'artifact checkpoint',
        editVia: 'web',
        type: 'snapshot',
        parentRevisionId,
      });
      expect(rev.page?.toString()).toBe(page._id.toString());
      expect(rev.savedBy?.toString()).toBe(user._id.toString());
      expect(rev.contributors?.map((id) => id.toString())).toEqual(contributorIds.map((id) => id.toString()));
      expect(rev.message).toBe('artifact checkpoint');
      expect(rev.editVia).toBe('web');
      expect(rev.type).toBe('snapshot');
      expect(rev.parentRevisionId?.toString()).toBe(parentRevisionId.toString());
    });

    test('pointer-aware resolution: omitting options.contentType on a pointerless Page defaults to markdown', async () => {
      const page = await seedPage('pointerless-default');
      const rev = await Revision.prepareRevision(page, 'body', user);
      expect(rev.contentType).toBe('markdown');
    });

    test('pointer-aware resolution: omitting options.contentType on a pointer-bearing artifact Page inherits the current kind', async () => {
      const page = await seedPage('pointer-inherit');
      const first = await Revision.prepareRevision(page, '<html></html>', user, {
        contentType: 'artifact',
        artifactPreWrite: { ok: true, body: '<html></html>' },
      });
      await first.save();
      page.revision = first._id;
      page.contentType = 'artifact';
      const rev = await Revision.prepareRevision(page, '<html>v2</html>', user, { artifactPreWrite: { ok: true, body: '<html>v2</html>' } });
      expect(rev.contentType).toBe('artifact');
    });

    test('AC-03: an artifact body without a pre-write success value, or with a different body, is rejected before the renderer', async () => {
      const page = await seedPage('artifact-no-mark');
      const spy = jest.spyOn(crowi.getRenderer(), 'runRender');
      try {
        await expect(Revision.prepareRevision(page, '<html></html>', user, { contentType: 'artifact' })).rejects.toThrow(ArtifactInternalError);
        await expect(
          Revision.prepareRevision(page, '<html>x</html>', user, { contentType: 'artifact', artifactPreWrite: { ok: true, body: '<html>y</html>' } }),
        ).rejects.toThrow(ArtifactInternalError);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    test('AC-03: a declared kind that differs from the current Revision is rejected before the renderer, ignoring a wrong Page hint', async () => {
      const page = await seedPage('kind-mismatch');
      const first = await Revision.prepareRevision(page, '<html></html>', user, {
        contentType: 'artifact',
        artifactPreWrite: { ok: true, body: '<html></html>' },
      });
      await first.save();
      page.revision = first._id;
      // The Page hint is wrong (markdown) but the current Revision is artifact.
      page.contentType = 'markdown';
      const spy = jest.spyOn(crowi.getRenderer(), 'runRender');
      try {
        await expect(Revision.prepareRevision(page, '# md', user, { contentType: 'markdown' })).rejects.toThrow(PageContentTypeConflictError);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    test('AC-03: a legacy Revision without contentType resolves to markdown; a dangling pointer is an internal error, not markdown', async () => {
      const legacyPage = await seedPage('legacy-kind');
      const legacy = await Revision.prepareRevision(legacyPage, 'legacy', user, { contentType: 'markdown' });
      await legacy.save();
      await Revision.collection.updateOne({ _id: legacy._id }, { $unset: { contentType: '' } });
      legacyPage.revision = legacy._id;
      const next = await Revision.prepareRevision(legacyPage, 'next', user);
      expect(next.contentType).toBe('markdown');

      const danglingPage = await seedPage('dangling-kind');
      danglingPage.revision = new mongoose.Types.ObjectId();
      await expect(Revision.prepareRevision(danglingPage, 'x', user)).rejects.toThrow(ArtifactInternalError);
    });

    test("pointer-aware resolution: a pointerless Page's own stray hint is not trusted as authority", async () => {
      const page = await seedPage('pointerless-hint-not-authority');
      // Simulate a stray hint left on a pointerless Page (never a real
      // persisted state this leaf produces, but the resolution formula
      // must not read it when `pageData.revision` is unset).
      page.contentType = 'artifact';
      const rev = await Revision.prepareRevision(page, 'body', user);
      expect(rev.contentType).toBe('markdown');
    });
  });
});

describe('Revision authorization stage (RFC-0026 mutation leaf)', () => {
  const revisions = () => mongoose.connection.collection('revisions');
  const stage = (pageId: mongoose.Types.ObjectId) => ({ id: new mongoose.Types.ObjectId(), pageId, accessVectorDigest: 'digest' });

  describe('W-2 の stage schema/index、不正stage、stage-less legacy、canonical stage/orphan、batch順序', () => {
    test('stores an optional stage under a partial index, admits only stage-less rows and the canonical staged pointers, and lists newest first', async () => {
      const Revision = crowi.model('Revision');
      const { loadRawPageVersionEvidence } = await import('src/service/page-authorization-evaluator');
      const { findReachableRevisions } = await import('src/service/page-access/revision-reachability');
      // The schema: an optional subdocument with required members, and a partial index on the stage's Page.
      expect(Revision.schema.path('authorizationStage')).toBeDefined();
      const indexes = await revisions().listIndexes().toArray();
      const partial = indexes.find((index) => JSON.stringify(index.key) === JSON.stringify({ 'authorizationStage.pageId': 1, _id: 1 }));
      expect(partial?.partialFilterExpression).toEqual({ 'authorizationStage.pageId': { $exists: true } });
      expect(partial?.unique).toBeFalsy();
      await expect(
        new Revision({
          path: '/stage/bad',
          body: 'b',
          page: new mongoose.Types.ObjectId(),
          authorizationStage: { pageId: new mongoose.Types.ObjectId() },
        }).validate(),
      ).rejects.toThrow();

      const pageId = new mongoose.Types.ObjectId();
      const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));
      const legacy = new mongoose.Types.ObjectId();
      const committed = new mongoose.Types.ObjectId();
      const canonical = new mongoose.Types.ObjectId();
      const orphan = new mongoose.Types.ObjectId();
      const nullStage = new mongoose.Types.ObjectId();
      const foreignStage = new mongoose.Types.ObjectId();
      await revisions().insertMany([
        { _id: legacy, path: '/stage/p', body: 'legacy', page: pageId, createdAt: at(1) },
        { _id: committed, path: '/stage/p', body: 'committed', page: pageId, createdAt: at(2) },
        { _id: canonical, path: '/stage/p', body: 'canonical', page: pageId, createdAt: at(3), authorizationStage: stage(pageId) },
        { _id: orphan, path: '/stage/p', body: 'orphan', page: pageId, createdAt: at(4), authorizationStage: stage(pageId) },
        // A null stage is not normalized into "committed"; a stage naming another Page is never this Page's.
        { _id: nullStage, path: '/stage/p', body: 'null', page: pageId, createdAt: at(5), authorizationStage: null },
        {
          _id: foreignStage,
          path: '/stage/p',
          body: 'foreign',
          page: pageId,
          createdAt: at(6),
          authorizationStage: { ...stage(new mongoose.Types.ObjectId()), id: new mongoose.Types.ObjectId() },
        },
      ]);
      await mongoose.connection
        .collection('pages')
        .insertOne({ _id: pageId, path: '/stage/p', status: 'published', grant: 1, redirectTo: null, revision: canonical, currentRevision: canonical });
      const evidence = await loadRawPageVersionEvidence(crowi, pageId);
      if (!evidence) throw new Error('setup: the Page must be readable');

      const listed = (await Revision.findRevisionIdList(evidence)).map((row) => String(row._id));
      expect(listed).toEqual([String(canonical), String(committed), String(legacy)]);
      expect((await Revision.findRevisionList(evidence)).map((row) => row.body)).toEqual(['canonical', 'committed', 'legacy']);
      // A batch is all reachable or nothing, newest first.
      expect((await findReachableRevisions(crowi, [legacy, canonical, committed], evidence))?.map((row) => String(row._id))).toEqual([
        String(canonical),
        String(committed),
        String(legacy),
      ]);
      for (const unreachable of [orphan, nullStage, foreignStage]) expect(await findReachableRevisions(crowi, [legacy, unreachable], evidence)).toBeNull();
    });
  });
});
