import { Types } from 'mongoose';
import { deletePageRowAfterPrepareRevision } from 'src/test/authorization-fixtures';
import type { MigrationApplicationModel } from 'src/models/migration-application';
import { seedStoredArtifactPage } from 'src/test/artifact-fixtures';
import { crowi, Fixture } from 'src/test/setup';

import { relocateReservedApiPaths } from './migrations/relocate-reserved-api-paths';
import { userUniquePrepare } from './migrations/user-unique-prepare';
import { createRegistry, MigrationRegistry } from './registry';
import { PreflightBlockedError, runBootMigrations } from './run-boot-migrations';
import { MigrationRunner, PageRewriteNotAppliedError } from './runner';
import { defineMigration, type MigrationContext, type MigrationDefinition } from './types';
import { creationFor } from 'src/test/page-write-helpers';

/**
 * RFC-0008 — runner reconciliation (§6.2), the boot two-layer split
 * (§4.2.1/§4.2.7), and the migrationApplications audit log (§7). Driven
 * through the booted Crowi harness so the runner builds a real
 * MigrationContext over mongodb-memory-server.
 */

const MigrationApplication = () => crowi.model('MigrationApplication') as MigrationApplicationModel;

// A fixture migration whose `isPending` flips after the (recording) stage
// runs, so we can exercise the "becomes clean after apply" path.
//
// `severity` defaults to 'blocking' so the existing boot-block test
// (`frt-pre-block`) keeps asserting a throw; flipping the default to
// 'cosmetic' would silently turn that into a no-throw (spec §"runner.test.ts
// 再固定").
function pendingOnce(id: string, layer: 'boot' | 'preflight' = 'preflight', severity: 'blocking' | 'cosmetic' = 'blocking') {
  const state = { pending: true, stageRuns: 0 };
  const base = {
    id,
    fromVersion: '1.x',
    toVersion: '2.0',
    description: `fixture ${id}`,
    isPending: async () => state.pending,
    detect: async () => ({ summary: '1 target remaining', counts: { targets: 1 } }),
    stages: [
      {
        name: 'transform',
        fn: async (_ctx: MigrationContext) => {
          state.stageRuns += 1;
          state.pending = false; // the work is now done
          return { name: 'transform', transformed: 1 };
        },
      },
    ],
  };
  // `severity` lives only on `preflight` defs; branch so the literal matches
  // the discriminated `MigrationDefinition` union (boot defs carry no severity).
  const def: MigrationDefinition = defineMigration(layer === 'preflight' ? { ...base, layer, severity } : { ...base, layer });
  return { def, state };
}

beforeEach(async () => {
  await MigrationApplication().deleteMany({});
});

describe('MigrationRunner.apply — reconciliation (§6.2)', () => {
  it('pending + no record → runs stages and records applied', async () => {
    const { def, state } = pendingOnce('frt-applied');
    const runner = new MigrationRunner(crowi);
    const outcome = await runner.apply(def);

    expect(outcome.result).toBe('applied');
    expect(state.stageRuns).toBe(1);
    const latest = await MigrationApplication().latestFor('frt-applied');
    expect(latest?.result).toBe('applied');
    expect(latest?.appliedBy).toMatch(/admin-cli@/);
  });

  it('not pending + no record → records detected-clean and runs no stage', async () => {
    const def = defineMigration({
      id: 'frt-clean',
      fromVersion: '1.x',
      toVersion: '2.0',
      layer: 'preflight',
      severity: 'blocking',
      description: 'clean',
      isPending: async () => false,
      stages: [{ name: 'noop', fn: async () => ({ name: 'noop' }) }],
    });
    const runner = new MigrationRunner(crowi);
    const outcome = await runner.apply(def);

    expect(outcome.result).toBe('detected-clean');
    expect((await MigrationApplication().latestFor('frt-clean'))?.result).toBe('detected-clean');
  });

  it('pending + already applied → re-applies (trusting inspection)', async () => {
    const { def, state } = pendingOnce('frt-reapply');
    // Pre-seed a prior `applied` record while data is still pending.
    await MigrationApplication().record({ migrationId: 'frt-reapply', result: 'applied' });
    state.pending = true;

    const runner = new MigrationRunner(crowi);
    const outcome = await runner.apply(def);

    expect(outcome.result).toBe('re-applied');
    expect(state.stageRuns).toBe(1);
  });

  it('not pending + already applied → consistent no-op, no new record', async () => {
    const def = defineMigration({
      id: 'frt-consistent',
      fromVersion: '1.x',
      toVersion: '2.0',
      layer: 'preflight',
      severity: 'blocking',
      description: 'consistent',
      isPending: async () => false,
      stages: [{ name: 'noop', fn: async () => ({ name: 'noop' }) }],
    });
    await MigrationApplication().record({ migrationId: 'frt-consistent', result: 'applied' });

    const runner = new MigrationRunner(crowi);
    await runner.apply(def);

    // Still exactly one record — no detected-clean was appended.
    expect(await MigrationApplication().countDocuments({ migrationId: 'frt-consistent' })).toBe(1);
  });

  it('dry-run → runs detect, no stages, no record', async () => {
    const { def, state } = pendingOnce('frt-dry');
    const runner = new MigrationRunner(crowi, { dryRun: true });
    const outcome = await runner.apply(def);

    expect(state.stageRuns).toBe(0);
    expect(outcome.stats).toEqual({ targets: 1 });
    expect(await MigrationApplication().countDocuments({ migrationId: 'frt-dry' })).toBe(0);
  });

  it('records failed and rethrows when a stage throws', async () => {
    const def = defineMigration({
      id: 'frt-fail',
      fromVersion: '1.x',
      toVersion: '2.0',
      layer: 'preflight',
      severity: 'blocking',
      description: 'fail',
      isPending: async () => true,
      stages: [
        {
          name: 'boom',
          fn: async () => {
            throw new Error('kaboom');
          },
        },
      ],
    });
    const runner = new MigrationRunner(crowi);
    await expect(runner.apply(def)).rejects.toThrow('kaboom');
    const latest = await MigrationApplication().latestFor('frt-fail');
    expect(latest?.result).toBe('failed');
    expect(latest?.error).toBe('kaboom');
  });
});

describe('MigrationRunner.mapBounded', () => {
  it('processes every item within the concurrency bound', async () => {
    const runner = new MigrationRunner(crowi, { concurrency: 3 });
    const seen: number[] = [];
    const { processed, interrupted } = await runner.mapBounded([1, 2, 3, 4, 5], async (n) => {
      seen.push(n);
    });
    expect(processed).toBe(5);
    expect(interrupted).toBe(false);
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('runBootMigrations — two layers (§4.2.1/§4.2.7)', () => {
  it('applies pending boot migrations and records them', async () => {
    const { def, state } = pendingOnce('frt-boot', 'boot');
    const registry = new MigrationRegistry([def]);

    const result = await runBootMigrations(crowi, { registry, policy: 'block' });

    expect(result.appliedBootIds).toEqual(['frt-boot']);
    expect(state.stageRuns).toBe(1);
    expect((await MigrationApplication().latestFor('frt-boot'))?.layer).toBe('boot');
  });

  it('blocks boot (throws) when a preflight migration is pending under block policy', async () => {
    const { def } = pendingOnce('frt-pre-block', 'preflight');
    const registry = new MigrationRegistry([def]);

    await expect(runBootMigrations(crowi, { registry, policy: 'block' })).rejects.toBeInstanceOf(PreflightBlockedError);
  });

  it('warns but continues when policy is warn', async () => {
    const { def } = pendingOnce('frt-pre-warn', 'preflight');
    const registry = new MigrationRegistry([def]);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await runBootMigrations(crowi, { registry, policy: 'warn' });
    // `frt-pre-warn` is `pendingOnce` default severity='blocking', downgraded
    // to a warning by the warn policy.
    expect(result.pendingBlockingIds).toEqual(['frt-pre-warn']);
    expect(result.pendingCosmeticIds).toEqual([]);
    warn.mockRestore();
  });

  it('is a clean no-op with the empty (Phase 1) registry', async () => {
    const result = await runBootMigrations(crowi, { registry: createRegistry([]), policy: 'block' });
    expect(result.appliedBootIds).toEqual([]);
    expect(result.pendingBlockingIds).toEqual([]);
    expect(result.pendingCosmeticIds).toEqual([]);
  });

  it('does not refuse boot when the only preflight migration is already clean', async () => {
    const def = defineMigration({
      id: 'frt-pre-clean',
      fromVersion: '1.x',
      toVersion: '2.0',
      layer: 'preflight',
      severity: 'blocking',
      description: 'clean preflight',
      isPending: async () => false,
      stages: [],
    });
    const result = await runBootMigrations(crowi, { registry: new MigrationRegistry([def]), policy: 'block' });
    expect(result.pendingBlockingIds).toEqual([]);
    expect(result.pendingCosmeticIds).toEqual([]);
  });

  it('does not block boot when a cosmetic preflight migration is pending under block policy', async () => {
    // BUG 2 fix: a cosmetic migration whose corpus-scan isPending stays true
    // (e.g. wikilink-format re-pending on new content) must NOT refuse boot.
    const { def } = pendingOnce('frt-pre-cosmetic', 'preflight', 'cosmetic');
    const registry = new MigrationRegistry([def]);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await runBootMigrations(crowi, { registry, policy: 'block' });

    expect(result.pendingCosmeticIds).toEqual(['frt-pre-cosmetic']);
    expect(result.pendingBlockingIds).toEqual([]);
    // The cosmetic-tagged warn-log carries the pending id.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cosmetic preflight migration(s) unapplied [frt-pre-cosmetic]'));
    warn.mockRestore();
  });

  it('blocks on blocking but warns on cosmetic when both are pending under block policy', async () => {
    const { def: blockingDef } = pendingOnce('frt-pre-blk', 'preflight', 'blocking');
    const { def: cosmeticDef } = pendingOnce('frt-pre-cos', 'preflight', 'cosmetic');
    const registry = new MigrationRegistry([blockingDef, cosmeticDef]);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    // The cosmetic warn-log fires *before* the throw; the error carries only
    // the blocking id. The result object is not returned on this path.
    await expect(runBootMigrations(crowi, { registry, policy: 'block' })).rejects.toMatchObject({
      name: 'PreflightBlockedError',
      pendingIds: ['frt-pre-blk'],
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cosmetic preflight migration(s) unapplied [frt-pre-cos]'));
    warn.mockRestore();
  });

  it('warns separately for blocking and cosmetic when both are pending under warn policy', async () => {
    const { def: blockingDef } = pendingOnce('frt-warn-blk', 'preflight', 'blocking');
    const { def: cosmeticDef } = pendingOnce('frt-warn-cos', 'preflight', 'cosmetic');
    const registry = new MigrationRegistry([blockingDef, cosmeticDef]);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await runBootMigrations(crowi, { registry, policy: 'warn' });

    expect(result.pendingBlockingIds).toEqual(['frt-warn-blk']);
    expect(result.pendingCosmeticIds).toEqual(['frt-warn-cos']);
    // Two distinct warn-logs, one per severity.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cosmetic preflight migration(s) unapplied [frt-warn-cos]'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('preflight migration(s) unapplied [frt-warn-blk] — data-integrity risk'));
    warn.mockRestore();
  });
});

// Case: D-2 の `explicitOnly` は probe / stage / 起動制約なし、付いていない定義の blocking / cosmetic と boot 自動適用を維持
describe('runBootMigrations — explicitOnly preflight migrations', () => {
  it('neither probes nor stages an explicitOnly migration and never gates boot on it', async () => {
    const state = { probes: 0, stageRuns: 0 };
    const explicit = defineMigration({
      id: 'frt-explicit-only',
      fromVersion: '1.x',
      toVersion: '2.0',
      layer: 'preflight',
      severity: 'blocking',
      explicitOnly: true,
      description: 'explicit only',
      isPending: async () => {
        state.probes += 1;
        return true;
      },
      stages: [
        {
          name: 'transform',
          fn: async () => {
            state.stageRuns += 1;
            return { name: 'transform' };
          },
        },
      ],
    });
    const result = await runBootMigrations(crowi, { registry: new MigrationRegistry([explicit]), policy: 'block' });
    expect(result).toEqual({ appliedBootIds: [], pendingBlockingIds: [], pendingCosmeticIds: [], policy: 'block' });
    expect(state).toEqual({ probes: 0, stageRuns: 0 });
    expect(await MigrationApplication().countDocuments({ migrationId: 'frt-explicit-only' })).toBe(0);
  });

  it('keeps blocking, cosmetic and boot auto-apply unchanged next to an explicitOnly migration', async () => {
    const explicit = defineMigration({
      id: 'frt-explicit-sibling',
      fromVersion: '1.x',
      toVersion: '2.0',
      layer: 'preflight',
      severity: 'blocking',
      explicitOnly: true,
      description: 'explicit only',
      isPending: async () => true,
      stages: [],
    });
    const { def: boot, state: bootState } = pendingOnce('frt-x-boot', 'boot');
    const { def: blocking } = pendingOnce('frt-x-blk', 'preflight', 'blocking');
    const { def: cosmetic } = pendingOnce('frt-x-cos', 'preflight', 'cosmetic');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const registry = new MigrationRegistry([explicit, boot, blocking, cosmetic]);
    await expect(runBootMigrations(crowi, { registry, policy: 'block' })).rejects.toMatchObject({ pendingIds: ['frt-x-blk'] });
    expect(bootState.stageRuns).toBe(1);

    const warned = await runBootMigrations(crowi, { registry, policy: 'warn' });
    expect(warned.pendingBlockingIds).toEqual(['frt-x-blk']);
    expect(warned.pendingCosmeticIds).toEqual(['frt-x-cos']);
    warn.mockRestore();
  });
});

describe('AC-17: PreflightBlockedError recovery guidance uses --id, never a bare apply', () => {
  it('lists every pending id and never recommends a bare `crowi-admin migrate apply`', async () => {
    const { def: a } = pendingOnce('frt-id-a', 'preflight');
    const { def: b } = pendingOnce('frt-id-b', 'preflight');
    const registry = new MigrationRegistry([a, b]);

    let caught: unknown;
    try {
      await runBootMigrations(crowi, { registry, policy: 'block' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PreflightBlockedError);
    const message = (caught as Error).message;
    expect(message).toContain('frt-id-a');
    expect(message).toContain('frt-id-b');
    expect(message).toContain('migrate plan');
    expect(message).toContain('migrate apply --id');
    // A bare `apply` with no `--id` is never suggested.
    expect(message).not.toMatch(/migrate apply(?!\s+--id)/);
  });
});

describe('registered migration severities (regression guard)', () => {
  it('keeps user-unique-prepare classified as blocking (else E11000 re-surfaces)', () => {
    expect(userUniquePrepare.severity).toBe('blocking');
  });

  it('keeps relocate-reserved-api-paths cosmetic (a path move is no E11000 hazard; must not gate boot)', () => {
    expect(relocateReservedApiPaths.severity).toBe('cosmetic');
  });
});

describe('MigrationRunner.apply — a rewrite target that vanished (RFC-0026 phase 1)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('aborts the migration and records failed when the rewrite target is missing', async () => {
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const [user] = await Fixture.generate('User', [{ name: 'Rewrite Tester', username: 'rewrite-tester', email: 'rewrite-tester@example.com' }]);
    const page = await Page.createPage('/migration-target-missing/page', 'before', user, { creation: creationFor(user) });
    // The Page row is removed after the rewrite loaded it and prepared the new revision, before the explicit update.
    deletePageRowAfterPrepareRevision(crowi);

    let laterStage = 0;
    const def = defineMigration({
      id: 'frt-rewrite-target-missing',
      fromVersion: '1.x',
      toVersion: '2.0',
      layer: 'preflight',
      severity: 'blocking',
      description: 'rewrites a page body that disappears',
      isPending: async () => true,
      stages: [
        {
          name: 'rewrite',
          fn: async (ctx: MigrationContext) => {
            await ctx.rewritePageBody(String(page._id), 'after', { sourceRevisionId: String(page.revision._id ?? page.revision) });
            return { name: 'rewrite', transformed: 1 };
          },
        },
        {
          name: 'never-reached',
          fn: async () => {
            laterStage += 1;
            return { name: 'never-reached' };
          },
        },
      ],
    });

    // The same sanitized error reaches the CLI / boot caller, and the migration stops there.
    const failure = await new MigrationRunner(crowi).apply(def).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(PageRewriteNotAppliedError);
    expect(failure).toMatchObject({ reason: 'page-version-changed', pageId: String(page._id) });
    expect(laterStage).toBe(0);

    // The application is recorded as failed, with only the fixed message: no id, path, filter or command.
    const latest = await MigrationApplication().latestFor('frt-rewrite-target-missing');
    expect(latest?.result).toBe('failed');
    expect(latest?.error).toBe('page body rewrite not applied (page-version-changed)');
    const recorded = JSON.stringify(latest);
    for (const secret of [String(page._id), '/migration-target-missing', '$set', 'filter'])
      expect({ secret, leaked: recorded.includes(secret) }).toEqual({ secret, leaked: false });
    await Revision.deleteMany({ path: /^\/migration-target-missing/ });
  });
});

describe('MigrationRunner — maintenance rewrites carry their source revision (RFC-0026 mutation leaf)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('W-4 の3 migrationからsourceRevisionId伝播、dry-run writeゼロ、conflict時failed、削除memberのmock追随', () => {
    it('hands each of the three body migrations the revision its body came from, writes nothing on a dry run, and fails a migration whose Page moved', async () => {
      const maintenance = await import('src/service/page-access/maintenance-page-write');
      const { wikilinkFormat } = await import('./migrations/wikilink-format');
      const { filesUrlToAttachments } = await import('./migrations/files-url-to-attachments');
      const { wikilinkHtmlRecover } = await import('./migrations/wikilink-html-recover');
      const Page = crowi.model('Page');
      const [admin] = await Fixture.generate('User', [{ name: 'W4 Runner', username: 'w4-runner', email: 'w4-runner@example.com', admin: true }]);
      const prefix = `/w4-runner-${Date.now()}`;
      const fixtures = [
        { migration: wikilinkFormat, path: `${prefix}/format`, body: 'see </docs/api> here' },
        { migration: filesUrlToAttachments, path: `${prefix}/files`, body: '![pic](/files/0123456789abcdef01234567)' },
        { migration: wikilinkHtmlRecover, path: `${prefix}/html`, body: 'see [[/font]] here' },
      ];
      for (const fixture of fixtures) await Page.createPage(fixture.path, fixture.body, admin, { creation: creationFor(admin) });

      // A dry run calls no maintenance write at all.
      const writes = jest.spyOn(maintenance, 'commitMaintenancePageRevision');
      for (const fixture of fixtures) await new MigrationRunner(crowi, { dryRun: true }).apply(fixture.migration);
      expect(writes).not.toHaveBeenCalled();
      writes.mockRestore();

      // Each migration names, as the source, the revision the Page pointed at when its body was read.
      for (const fixture of fixtures) {
        const page = await Page.findOne({ path: fixture.path }).lean();
        const seen: unknown[] = [];
        const real = maintenance.commitMaintenancePageRevision;
        jest.spyOn(maintenance, 'commitMaintenancePageRevision').mockImplementation(async (c, input) => {
          if (input.effects === 'event-emitting' && String(input.pageId) === String(page?._id)) seen.push(input.sourceRevisionId);
          return real(c, input);
        });
        const outcome = await new MigrationRunner(crowi).apply(fixture.migration);
        jest.restoreAllMocks();
        expect({ id: fixture.migration.id, result: outcome.result }).toEqual({ id: fixture.migration.id, result: 'applied' });
        expect({ id: fixture.migration.id, sources: seen.map(String) }).toEqual({ id: fixture.migration.id, sources: [String(page?.revision)] });
      }

      // The Page moves between the read and the rewrite: the stage fails and the application is recorded failed.
      const moved = `${prefix}/moved`;
      await Page.createPage(moved, 'see </docs/moved> here', admin, { creation: creationFor(admin) });
      const real = maintenance.commitMaintenancePageRevision;
      jest.spyOn(maintenance, 'commitMaintenancePageRevision').mockImplementation(async (c, input) => {
        const target = await Page.findOne({ path: moved }).lean();
        if (input.effects === 'event-emitting' && String(input.pageId) === String(target?._id)) {
          await crowi.model('Page').collection.updateOne({ _id: target?._id }, { $set: { revision: new (await import('mongoose')).Types.ObjectId() } });
        }
        return real(c, input);
      });
      const failure = await new MigrationRunner(crowi).apply(wikilinkFormat).catch((err: unknown) => err);
      jest.restoreAllMocks();
      expect(failure).toBeInstanceOf(PageRewriteNotAppliedError);
      expect((await MigrationApplication().latestFor('wikilink-format'))?.result).toBe('failed');

      // The removed context member is gone: a stage sees no separate Yjs invalidation to call.
      let members: string[] = [];
      const probe = defineMigration({
        id: 'w4-context-probe',
        fromVersion: '1.x',
        toVersion: '2.0',
        layer: 'preflight',
        severity: 'blocking',
        description: 'reads the context it is given',
        isPending: async () => true,
        stages: [
          {
            name: 'probe',
            fn: async (ctx: MigrationContext) => {
              members = Object.keys(ctx);
              return { name: 'probe' };
            },
          },
        ],
      });
      await new MigrationRunner(crowi).apply(probe);
      expect(members).toContain('rewritePageBody');
      expect(members).not.toContain('invalidateYjsPersistence');
    });
  });
});

describe('rewritePageBody — artifact pages are never rewritten (RFC-0020 §1)', () => {
  const PATH_PREFIX = '/runner-rewrite-body';
  let admin: Awaited<ReturnType<typeof Fixture.generate>>[number];

  beforeAll(async () => {
    [admin] = await Fixture.generate('User', [
      { name: 'Rewrite Admin', username: `rewriteAdmin${Date.now()}`, email: `rewrite-admin-${Date.now()}@example.com`, admin: true },
    ]);
  });

  afterEach(async () => {
    await crowi.model('Page').deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
    await crowi.model('Revision').deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
  });

  /** Runs one stage that calls `ctx.rewritePageBody` for `pageId`. */
  const rewriteViaRunner = async (id: string, pageId: string, body: string, sourceRevisionId: string, userId?: string) => {
    const def = defineMigration({
      id,
      fromVersion: '1.x',
      toVersion: '2.0',
      layer: 'preflight',
      severity: 'cosmetic',
      description: 'rewrite fixture',
      isPending: async () => true,
      stages: [
        {
          name: 'rewrite',
          fn: async (ctx: MigrationContext) => {
            await ctx.rewritePageBody(pageId, body, { sourceRevisionId, ...(userId ? { userId } : {}) });
            return { name: 'rewrite', transformed: 1 };
          },
        },
      ],
    });
    await new MigrationRunner(crowi).apply(def);
  };

  it.each([
    ['the Page hint is artifact', 'artifact' as const],
    ['the Page hint is missing (the current Revision is the authority)', null],
    ['the Page hint wrongly says markdown', 'markdown' as const],
  ])('AC-07: is a no-op when %s and the current Revision is an artifact', async (_label, hint) => {
    const { pageId, revisionId } = await seedStoredArtifactPage({
      path: `${PATH_PREFIX}/artifact-${hint ?? 'none'}`,
      body: '<html></html>',
      userId: admin._id,
      pageContentType: hint,
    });
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const before = await Page.collection.findOne({ _id: new Types.ObjectId(pageId) });

    await rewriteViaRunner(`frt-rewrite-artifact-${hint ?? 'none'}`, pageId, '# markdown over an artifact', revisionId);

    expect(await Page.collection.findOne({ _id: before?._id })).toEqual(before);
    expect(await Revision.countDocuments({ page: before?._id })).toBe(1);
    expect((await Revision.findById(revisionId).lean())?.body).toBe('<html></html>');
  });

  it('AC-07: rewrites a Markdown page declaring markdown, keeping timestamps and grant', async () => {
    const Page = crowi.model('Page');
    const created = await Page.createPage(`${PATH_PREFIX}/markdown`, '# before', admin, { creation: creationFor(admin), grant: Page.GRANT_RESTRICTED });
    const before = await Page.findById(created._id).lean();

    await rewriteViaRunner('frt-rewrite-markdown', String(created._id), '# after', String(before?.revision), String(admin._id));

    const after = await Page.findById(created._id).populate('revision');
    expect(after?.revision.body).toBe('# after');
    expect(after?.revision.contentType).toBe('markdown');
    expect(after?.grant).toBe(before?.grant);
    expect(after?.updatedAt?.getTime()).toBe(before?.updatedAt?.getTime());
    expect(String(after?.lastUpdateUser)).toBe(String(before?.lastUpdateUser));
  });
});
