import fs from 'node:fs';
import path from 'node:path';
import type { ImportAttachmentRepository } from 'src/repository/import-attachment-repository';
import type { ImportPeopleRolesRepository } from 'src/repository/import-people-roles-repository';
import {
  assertImportResumeRead,
  assertImportStep,
  assertPageCreationResumeRead,
  assertWritableImportStep,
  type CoreImportSessionInput,
  closeImportAuthority,
  type ImportAuthority,
  openImportAuthority,
  type PlannedStep,
  readImportResumeReadContext,
  readImportStepContext,
} from './authority';
import type { PlannedPageCreation } from './page-publication';

const RUN = 'a'.repeat(24);
const step = (index = 0): PlannedStep => ({
  index,
  runId: RUN,
  kind: 'person.create',
  userId: 'b'.repeat(24),
  sourceRefDigest: 'c'.repeat(64),
  username: 'someone',
  name: 'Some One',
  auditOperationId: 'd'.repeat(24),
});

function session(overrides: Partial<CoreImportSessionInput> = {}, claim = { completedSteps: 0, verifyOnly: false }) {
  const repository = { storeIdentity: {} } as ImportPeopleRolesRepository;
  const input: CoreImportSessionInput = {
    storeIdentity: repository.storeIdentity,
    repository,
    planDigest: 'e'.repeat(64),
    runId: RUN,
    executionAt: '2026-12-01T00:00:00.000Z',
    readAcceptedStep: async (index) => (index < 3 ? step(index) : null),
    assertClaim: async () => claim,
    expectedActorAt: async () => ({ generation: 0, roleIds: [], createdAt: null }),
    expectedPerson: async () => null,
    expectedRole: async () => null,
    isPlannedNewPolicy: () => false,
    attachmentRepository: { storeIdentity: repository.storeIdentity } as ImportAttachmentRepository,
    bundle: {} as CoreImportSessionInput['bundle'],
    upload: { maxBytes: 0, allowedMime: [] },
    tmpDir: '',
    pageCreationRepository: { storeIdentity: repository.storeIdentity } as CoreImportSessionInput['pageCreationRepository'],
    orderedHistoryRepository: { storeIdentity: repository.storeIdentity } as CoreImportSessionInput['orderedHistoryRepository'],
    readAcceptedLinks: async () => [],
    readPreparedRevision: async () => null,
    readPageExpectedProgress: async () => {
      throw new Error('not used');
    },
    readPageAccessCoverage: async () => {
      throw new Error('not used');
    },
    assertCreationTarget: async () => undefined,
    ...overrides,
  };
  return input;
}

describe('import authority', () => {
  it('opens only for the store its repository was built on', () => {
    expect(() => openImportAuthority(session({ storeIdentity: {} }))).toThrow(expect.objectContaining({ code: 'authority-invalid' }));
  });

  it('refuses an attachment repository built on another store', () => {
    const attachmentRepository = { storeIdentity: {} } as ImportAttachmentRepository;
    expect(() => openImportAuthority(session({ attachmentRepository }))).toThrow(expect.objectContaining({ code: 'authority-invalid' }));
  });

  it('accepts exactly the accepted plan entry of this run and writes only the step the claim is at', async () => {
    const authority = openImportAuthority(session());
    const context = await assertImportStep(authority, step(), 'apply');
    expect(readImportStepContext(context).writable).toBe(true);
    await expect(assertWritableImportStep(context)).resolves.toBeDefined();
    await expect(assertImportStep(authority, { ...step(), name: 'Another' } as PlannedStep, 'apply')).rejects.toThrow();
    await expect(assertImportStep(authority, { ...step(), runId: 'f'.repeat(24) }, 'apply')).rejects.toThrow();
    await expect(assertImportStep(authority, step(1), 'apply')).rejects.toThrow();
    await expect(assertImportStep(authority, step(7), 'apply')).rejects.toThrow();
  });

  it('refuses a forged, a copied and a closed authority, and a lost claim', async () => {
    await expect(assertImportStep({} as ImportAuthority, step(), 'apply')).rejects.toThrow();
    const authority = openImportAuthority(session());
    await expect(assertImportStep({ ...authority } as ImportAuthority, step(), 'apply')).rejects.toThrow();
    const context = await assertImportStep(authority, step(), 'apply');
    closeImportAuthority(authority);
    await expect(assertImportStep(authority, step(), 'apply')).rejects.toThrow();
    await expect(assertWritableImportStep(context)).rejects.toThrow();
    const lost = openImportAuthority(
      session({
        assertClaim: async () => {
          throw new Error('claim-lost');
        },
      }),
    );
    await expect(assertImportStep(lost, step(), 'apply')).rejects.toThrow(expect.objectContaining({ code: 'authority-invalid' }));
  });

  it('gives no write to a finished step, a verify or a verify-only run', async () => {
    for (const [input, mode] of [
      [session({}, { completedSteps: 1, verifyOnly: false }), 'apply'],
      [session(), 'verify'],
      [session({}, { completedSteps: 0, verifyOnly: true }), 'apply'],
    ] as const) {
      const context = await assertImportStep(openImportAuthority(input), step(), mode);
      expect(readImportStepContext(context).writable).toBe(false);
      await expect(assertWritableImportStep(context)).rejects.toThrow();
    }
  });

  it('refuses a page creation repository built on another store', () => {
    const pageCreationRepository = { storeIdentity: {} } as CoreImportSessionInput['pageCreationRepository'];
    expect(() => openImportAuthority(session({ pageCreationRepository }))).toThrow(expect.objectContaining({ code: 'authority-invalid' }));
  });

  it('refuses an ordered history repository built on another store', () => {
    const orderedHistoryRepository = { storeIdentity: {} } as CoreImportSessionInput['orderedHistoryRepository'];
    expect(() => openImportAuthority(session({ orderedHistoryRepository }))).toThrow(expect.objectContaining({ code: 'authority-invalid' }));
  });

  it('gives a page.create step the same checks, and a resume read that can never write', async () => {
    const creation = { index: 1, runId: RUN, kind: 'page.create', page: { path: '/x' } } as unknown as PlannedPageCreation;
    const input = session({ readAcceptedStep: async (index) => (index === 1 ? creation : null) }, { completedSteps: 0, verifyOnly: false });
    const authority = openImportAuthority(input);
    await expect(assertImportStep(authority, creation, 'apply')).rejects.toThrow();
    const read = await assertPageCreationResumeRead(authority, creation);
    expect(readImportStepContext(read).writable).toBe(false);
    await expect(assertWritableImportStep(read)).rejects.toThrow();
    await expect(assertPageCreationResumeRead(authority, { ...creation, page: { path: '/y' } } as unknown as PlannedPageCreation)).rejects.toThrow();
    await expect(assertPageCreationResumeRead(openImportAuthority(session()), creation)).rejects.toThrow();
    await expect(assertPageCreationResumeRead({} as ImportAuthority, creation)).rejects.toThrow();

    const inventory = await assertImportResumeRead(authority);
    await expect(readImportResumeReadContext(inventory)).resolves.toMatchObject({ runId: RUN, completedSteps: 0, storeIdentity: input.storeIdentity });
    await expect(readImportResumeReadContext({ ...inventory })).rejects.toThrow();
    closeImportAuthority(authority);
    await expect(readImportResumeReadContext(inventory)).rejects.toThrow();
    await expect(assertImportResumeRead(authority)).rejects.toThrow();
    await expect(assertPageCreationResumeRead(authority, creation)).rejects.toThrow();
  });

  it('is opened in production only by the maintenance composition a later spec adds', () => {
    const root = path.resolve(__dirname, '../..');
    const allowed = new Set([path.join(root, 'service/import/authority.ts'), path.join(root, 'service/import/maintenance.ts')]);
    const users: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!['node_modules', 'test', '__fixtures__'].includes(entry.name)) walk(full);
        } else if (/\.ts$/.test(entry.name) && !/\.(test|test-d|d)\.ts$/.test(entry.name) && !allowed.has(full)) {
          if (fs.readFileSync(full, 'utf-8').includes('openImportAuthority')) users.push(path.relative(root, full));
        }
      }
    };
    walk(root);
    expect(users).toEqual([]);
  });
});
