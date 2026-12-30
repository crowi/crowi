/** What a run proves after writing, what it reports, and what it hands to the finish. */
import path from 'node:path';
import { blobPath } from '@crowi/import-contract';
import mongoose, { Types } from 'mongoose';
import * as peopleRolesRepository from 'src/repository/mongoose/import-people-roles-repository';
import { closeImportAuthority, openImportAuthority } from 'src/service/import/authority';
import * as bodyPreparation from 'src/service/import/body-preparation';
import * as bodyProvider from 'src/service/import/body-provider';
import * as recordIndex from 'src/service/import/import-record-index';
import * as peopleRoles from 'src/service/import/people-roles';
import { makeUser, newId } from 'src/test/authorization-fixtures';
import { stepIndexOf, stopRun } from 'src/test/import-run-faults';
import {
  composeTestContext,
  createImportRunFixture,
  createImportRunWorld,
  type ImportRunFixture,
  importRunCounts,
  raw,
  removeImportRunFixture,
  reopenPageWrites,
  snapshotDatabase,
} from 'src/test/import-run-fixture';
import { crowi } from 'src/test/setup';
import { formatImportRunReport } from './import-run-report';
import { type ImportRunSession, verifyWrittenImport } from './import-run-steps';
import { applyImport, type ImportRunContext, takeImportFinishHandoff, verifyImport } from './maintenance';
import type { PlannedRole } from './people-roles';

let full: ImportRunFixture;
/** The same source planned a second time: another run of the same data. */
let again: ImportRunFixture;
let restore: () => Promise<void>;

beforeAll(async () => {
  const world = await createImportRunWorld();
  full = await createImportRunFixture(world);
  again = await createImportRunFixture(world);
  restore = await snapshotDatabase();
});
afterAll(async () => {
  await removeImportRunFixture(full);
  await removeImportRunFixture(again);
});
afterEach(async () => {
  jest.restoreAllMocks();
  reopenPageWrites();
  await restore();
});

const apply = (context = composeTestContext()) => applyImport(full.input, context);
const runRow = () => raw('importRuns').findOne({});

describe('the read-back of a run (AC-15, AC-17)', () => {
  let written: () => Promise<void>;

  beforeEach(async () => {
    await expect(apply()).resolves.toMatchObject({ kind: 'written' });
    reopenPageWrites();
    written = await snapshotDatabase();
  });

  const topPage = () => ({ _id: new Types.ObjectId(full.plan.pages.find((page) => page.ref === 'page/top')?.pageId) });
  const mapped = () => ({ _id: full.world.mappedUser });

  /** Every stored document but the run row, whose claim a verify takes and gives back. */
  const contents = async () => {
    const collections = await mongoose.connection.db!.listCollections({ type: 'collection' }).toArray();
    const names = collections.map(({ name }) => name).filter((name) => name !== 'importRuns' && !name.startsWith('system.'));
    return Promise.all(names.sort().map(async (name) => [name, await raw(name).find({}).sort({ _id: 1 }).toArray()]));
  };

  const drifts: readonly (readonly [string, () => Promise<unknown>])[] = [
    ['a missing page', () => raw('pages').deleteOne(topPage())],
    ...(
      [
        ['commentCount', 1],
        ['metadata', { a: 1 }],
        ['collabLifecycleVersion', 1],
        ['yjsState', new mongoose.mongo.Binary(Buffer.from('x'))],
        ['yjsCheckpointAt', new Date()],
        ['historyTransition', { kind: 'rename' }],
        ['currentRevision', new Types.ObjectId()],
      ] as const
    ).map(([field, value]) => [`a changed ${field}`, () => raw('pages').updateOne(topPage(), { $set: { [field]: value } })] as const),
    [
      'a changed body',
      () => {
        const revision = full.plan.pages.find((page) => page.ref === 'page/top')?.currentRevisionId;
        return raw('revisions').updateOne({ _id: new Types.ObjectId(revision) }, { $set: { body: 'edited' } });
      },
    ],
    [
      'an extra page',
      async () => {
        const { creationReceipt: _receipt, ...published } = (await raw('pages').findOne(topPage())) as Record<string, unknown>;
        await raw('pages').insertOne({ ...published, _id: newId(), path: '/imported/extra', authorizationPath: '/imported/extra' } as never);
      },
    ],
    ['a changed permission', () => raw('userauthorizationstates').updateOne({ userId: full.world.admin }, { $set: { roleIds: [] } })],
    ['a changed email of a mapped person', () => raw('users').updateOne(mapped(), { $set: { email: 'moved@example.invalid' } })],
  ];

  it('finds every drift without writing, and leaves the last stop as it was', async () => {
    const codes: Record<string, string> = {};
    for (const [name, drift] of drifts) {
      await written();
      await drift();
      const stored = async () => {
        const { updatedAt: _at, ...row } = (await runRow()) as Record<string, unknown>;
        return row;
      };
      const before = { contents: await contents(), row: await stored() };
      const result = await verifyImport(full.input, composeTestContext());
      reopenPageWrites();
      codes[name] = 'code' in result ? result.code : result.kind;
      expect({ name, contents: await contents() }).toEqual({ name, contents: before.contents });
      expect(await stored()).toEqual(before.row);
    }
    expect(codes).toEqual({
      'a missing page': 'receipt-conflict',
      'a changed commentCount': 'target-changed',
      'a changed metadata': 'target-changed',
      'a changed collabLifecycleVersion': 'target-changed',
      'a changed yjsState': 'target-changed',
      'a changed yjsCheckpointAt': 'target-changed',
      'a changed historyTransition': 'target-changed',
      'a changed currentRevision': 'target-changed',
      'a changed body': 'revision-stage-conflict',
      'an extra page': 'page-path-conflict',
      'a changed permission': 'page-access-mismatch',
      'a changed email of a mapped person': 'target-changed',
    });
  });

  it('reads the uses of each Role once in a read-back of the whole run', async () => {
    const reads: string[] = [];
    const create = peopleRolesRepository.createImportPeopleRolesRepository;
    jest.spyOn(peopleRolesRepository, 'createImportPeopleRolesRepository').mockImplementation((given) => {
      const repository = create(given);
      return {
        ...repository,
        readMappedRoleUses: (roleId: string) => {
          reads.push(roleId);
          return repository.readMappedRoleUses(roleId);
        },
      };
    });
    await expect(verifyImport(full.input, composeTestContext())).resolves.toMatchObject({ kind: 'verified' });
    expect(reads.length).toBe(new Set(reads).size);
    expect(reads.length).toBeGreaterThan(0);
  });

  it('builds the body builder and the record index once, and prepares each version once', async () => {
    const builder = jest.spyOn(bodyProvider, 'createBodyInputBuilder');
    const index = jest.spyOn(recordIndex, 'openImportRecordIndex');
    const prepare = jest.spyOn(bodyPreparation, 'prepareImportedRevision');
    await expect(verifyImport(full.input, composeTestContext())).resolves.toMatchObject({ kind: 'verified' });
    expect([builder.mock.calls.length, index.mock.calls.length]).toEqual([1, 1]);
    expect(prepare.mock.calls.length).toBeLessThanOrEqual(full.plan.revisions.filter((revision) => revision.selected).length);
  });

  it('keeps the run row the same size whatever the number of steps', async () => {
    const size = mongoose.mongo.BSON.calculateObjectSize((await runRow()) as never);
    expect(size).toBeLessThan(1024);
  });

  it('gives a verify no authority to write, and no authority after the run has ended', async () => {
    const execute = jest.spyOn(peopleRoles, 'executePersonStep');
    await expect(verifyImport(full.input, composeTestContext())).resolves.toMatchObject({ kind: 'verified' });
    const [step, authority, mode] = execute.mock.calls[0];
    expect(mode).toBe('verify');
    await expect(peopleRoles.executePersonStep(step, authority, 'verify')).resolves.toMatchObject({ code: 'authority-invalid' });
  });
});

describe('the authority of a session (AC-17)', () => {
  it('writes neither a later step, nor under a verify, nor without the claim', async () => {
    const context = composeTestContext();
    const index = stepIndexOf(full.plan, 'role.create');
    let session: ImportRunSession | undefined;
    let held = 0;
    const open = context.openSession;
    const advance = context.runs.advance;

    /** The role step through an authority of the session's own, which may write nothing it is refused. */
    const attempt = async (input: ImportRunSession['authorityInput'], code = 'authority-invalid') => {
      const authority = openImportAuthority(input);
      const step = (await input.readAcceptedStep(index)) as PlannedRole;
      const before = await importRunCounts();
      const answered = await peopleRoles.executeRoleStep(step, authority, 'apply').catch((error: unknown) => error);
      expect(answered).toMatchObject({ code });
      expect(await importRunCounts()).toEqual(before);
      closeImportAuthority(authority);
    };

    await expect(
      apply({
        ...context,
        async openSession(...args) {
          session = await open(...args);
          return session;
        },
        runs: {
          ...context.runs,
          advance: async (...args: Parameters<typeof advance>) => {
            if (args[2] === 0) {
              const input = session!.authorityInput;
              // The claim is held and the run stands at step 0, so the role step is a later one.
              await attempt(input);
              // A verify standing at the role step itself only reads: it finds nothing written and writes nothing.
              await attempt({ ...input, assertClaim: async () => ({ completedSteps: index, verifyOnly: true }) }, 'operation-missing');
              held++;
            }
            return advance(...args);
          },
        },
      }),
    ).resolves.toMatchObject({ kind: 'written' });
    expect(held).toBe(1);
    // The claim was released with the last record.
    await attempt(session!.authorityInput);
  });
});

describe('the read-back of an unfinished run (AC-15)', () => {
  it('accepts a second membership of a person that was written but not recorded', async () => {
    // alice's two memberships: the second is written when the run stops, its progress not.
    const alice = full.plan.memberships.map((entry) => entry.step.userId).find((id, i, all) => all.indexOf(id) !== i) as string;
    const second = full.plan.steps.filter((step) => step.kind === 'membership.add' && step.targetId === alice)[1].index;
    const context = await stopRun(full, { at: 'after-step', index: second });
    await expect(verifyImport(full.input, context)).resolves.toMatchObject({ kind: 'stopped', code: 'not-written' });
  });

  it('takes an account the run did not create as no difference', async () => {
    const context = await stopRun(full, { at: 'before-step', index: stepIndexOf(full.plan, 'membership.add') });
    await makeUser(crowi);
    await expect(verifyImport(full.input, context)).resolves.toMatchObject({ kind: 'stopped', code: 'not-written' });
  });
});

describe('the report (AC-16)', () => {
  it('names the counts, the step and the subject of a stop', async () => {
    const context = composeTestContext();
    const open = context.openSession;
    const blob = path.join(full.bundleDir, blobPath(full.plan.attachments[0].sha256));
    const result = await apply({
      ...context,
      async openSession(...args) {
        const session = await open(...args);
        return { ...session, authorityInput: { ...session.authorityInput, bundle: { ...session.authorityInput.bundle, dir: path.dirname(blob) } } };
      },
    });
    const index = stepIndexOf(full.plan, 'attachment.store');
    expect(result).toMatchObject({ kind: 'stopped', code: 'bundle-damaged', report: { lastStop: { stepIndex: index, code: 'bundle-damaged' } } });
    const page = full.plan.pages.find((found) => found.ref === 'page/top');
    expect(result.report.subject).toMatchObject({ path: page?.path });
    expect(result.report.counts).toMatchObject({ people: { done: 2, total: 2 }, files: { done: 0, total: 1 } });
    expect(formatImportRunReport(result.report, 'ja')).toContain('取り込みデータ (bundle) が壊れているか欠けています');
  });

  it('says nothing was written when the target of an unstarted run has changed', async () => {
    const context = await stopRun(full, { at: 'mark-writing', when: 'before' });
    await raw('users').updateOne({ _id: full.world.mappedUser }, { $set: { name: 'renamed' } });
    const result = await apply(context);
    expect(result).toMatchObject({ code: 'target-changed', report: { lastStop: { stepIndex: null, code: 'target-changed' } } });
    expect(formatImportRunReport(result.report, 'en')).toContain('Nothing has been written');
  });

  it('knows nothing about another holder’s counts and subject', async () => {
    const context = await stopRun(full, { at: 'mark-writing', when: 'after' });
    const result = await applyImport(again.input, context);
    expect(result.report).toMatchObject({ counts: null, subject: null, code: 'source-already-used' });
  });
});

describe('the handoff and the current pages (AC-20)', () => {
  const key = (context: ImportRunContext) => ({ planDigest: full.input.planDigest, ctx: context });

  it('gives the content once, to the same plan and context only', async () => {
    const context = composeTestContext();
    const result = await apply(context);
    const handoff = result.handoff!;
    expect(takeImportFinishHandoff(handoff, { ...key(context), planDigest: '0'.repeat(64) })).toBeNull();
    expect(takeImportFinishHandoff(handoff, { ...key(context), ctx: { ...context } })).toBeNull();
    expect(takeImportFinishHandoff(handoff, key(context))).toMatchObject({ verified: true });
    expect(takeImportFinishHandoff(handoff, key(context))).toBeNull();

    reopenPageWrites();
    const second = await apply(context);
    expect(second).toMatchObject({ code: 'already-written' });
    expect(takeImportFinishHandoff(second.handoff!, key(context))).toMatchObject({ verified: false });
  });

  it('takes no claim for a finished run, and reads a finishing stop', async () => {
    await expect(apply()).resolves.toMatchObject({ kind: 'written' });
    reopenPageWrites();
    await raw('importRuns').updateOne(
      {},
      {
        $set: {
          state: 'complete',
          finishProgress: { backlink: 'done', search: 'rebuilt', finalCheck: 'done' },
          lastStop: { stepIndex: null, code: 'search-failed' },
        },
      },
    );
    const context = composeTestContext();
    const claim = jest.spyOn(context.runs, 'claim');
    await expect(apply(context)).resolves.toMatchObject({ kind: 'stopped', code: 'already-written' });
    expect(claim).not.toHaveBeenCalled();
    await expect(verifyImport(full.input, context)).resolves.toMatchObject({ kind: 'verified' });
    expect(await runRow()).toMatchObject({ state: 'complete', claim: null });
  });

  it('calls back once for the current version of every page', async () => {
    const context = composeTestContext();
    await expect(apply(context)).resolves.toMatchObject({ kind: 'written' });
    const session = await context.openSession(
      full.plan,
      {
        dir: full.bundleDir,
        manifest: (await import('@crowi/import-contract').then((m) => m.readManifest(full.bundleDir))).manifest,
        bundleDigest: full.plan.bundleDigest,
      },
      async () => ({
        completedSteps: full.plan.steps.length,
        verifyOnly: true,
      }),
    );
    const authority = openImportAuthority(session.authorityInput);
    const seen: string[] = [];
    const result = await verifyWrittenImport(session, authority, async (evidence) => {
      seen.push(evidence.currentRevisionId);
      expect(evidence.body).not.toBe(undefined);
    });
    expect(result.kind).toBe('already-applied');
    expect(seen.sort()).toEqual(full.plan.pages.map((page) => page.currentRevisionId).sort());
  });
});
