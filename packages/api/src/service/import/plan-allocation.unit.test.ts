import { type BundleSource, qualifyRef, sha256Hex, sourceRefDigest } from '@crowi/import-contract';
import type { AllocatedIdentity } from 'src/repository/import-plan-target-repository';
import {
  allocateImportIdentifiers,
  applyImportRevisionSelection,
  assertAllocatedIdsAbsent,
  classifyImportBody,
  collectAllocatedIdentities,
  createImportIdSource,
  deriveImportAttachmentKeys,
  IMPORT_POLICY_CREATE_COMMAND,
  type ImportRevisionInput,
  planRevisionDates,
} from './plan-allocation';
import { ImportPlanSchema, type PlanRef } from './plan-types';

const source = { kind: 'fixture', instance: 'src', dataset: 'ds', adapter: { name: 'a', version: '1' }, contractVersion: '1.0' } as BundleSource;
const EXECUTION_AT = '2026-03-01T00:00:00.000Z';
const id = (n: number) => n.toString(16).padStart(24, '0');

const fixedIds = () => {
  let counter = 0;
  return createImportIdSource({
    clock: () => new Date(EXECUTION_AT),
    random: (size) => {
      counter++;
      return Buffer.from(counter.toString(16).padStart(size * 2, '0'), 'hex');
    },
    uuid: () => `00000000-0000-4000-8000-${(++counter).toString(16).padStart(12, '0')}`,
  });
};

const revision = (name: string, ordinal: number, date: string | null, extra: Partial<ImportRevisionInput> = {}): ImportRevisionInput => ({
  ref: `revision/${name}`,
  page: 'page/p',
  ordinal,
  date,
  dateKnown: date !== null,
  current: false,
  ...classifyImportBody(name),
  ...extra,
});

const dates = (revisions: ImportRevisionInput[], createdAt: string | null = null) => {
  const result = planRevisionDates({ pages: [{ ref: 'page/p', createdAt }], revisions, executionAt: EXECUTION_AT });
  if (result.kind !== 'complete') throw new Error(JSON.stringify(result.issues));
  return result.value;
};

describe('plan allocation: revision dates and selection (AC-16)', () => {
  it('stops when the current revision is not the last one', () => {
    const result = planRevisionDates({
      pages: [{ ref: 'page/p' }],
      revisions: [revision('b', 1, null), revision('a', 0, null, { current: true })],
      executionAt: EXECUTION_AT,
    });
    expect(result).toMatchObject({ kind: 'issues', issues: [{ code: 'current-not-last', refs: ['page/p'] }] });
  });

  it('keeps known dates, even equal or non-monotonic ones, and fills unknown ones from the nearest earlier one', () => {
    const planned = dates([
      revision('a', 0, null),
      revision('b', 1, '2026-02-02T00:00:00.000Z'),
      revision('c', 2, null),
      revision('d', 3, '2026-02-02T00:00:00.000Z'),
      revision('e', 4, '2026-01-01T00:00:00.000Z', { current: true }),
    ]);
    expect(planned.pages[0].revisions.map((r) => [r.createdAt.slice(0, 10), r.dateKnown])).toEqual([
      ['2026-02-02', false],
      ['2026-02-02', true],
      ['2026-02-02', false],
      ['2026-02-02', true],
      ['2026-01-01', true],
    ]);
    expect(dates([revision('a', 0, null, { current: true })]).pages[0].revisions[0]).toMatchObject({ createdAt: EXECUTION_AT, dateKnown: false });
  });

  it('treats a date after the execution time as unknown and reports the count per page', () => {
    const planned = dates(
      [
        revision('a', 0, '2027-01-01T00:00:00.000Z'),
        revision('b', 1, '2026-01-01T00:00:00.000Z'),
        revision('c', 2, '2030-01-01T00:00:00.000Z', { current: true }),
      ],
      '2027-01-01T00:00:00.000Z',
    );
    expect(planned.pages[0].createdAt).toBeNull();
    expect(planned.pages[0].revisions.map((r) => r.dateKnown)).toEqual([false, true, false]);
    expect(planned.losses).toEqual([expect.objectContaining({ kind: 'futureDate', ref: 'page/p', action: 'unknown-date', count: 2 })]);
  });

  const select = (choice: 'all' | 'current-only', revisions: ImportRevisionInput[], createdAt: string | null) => {
    const planned = dates(revisions, createdAt);
    const identifiers = allocateImportIdentifiers({ runId: id(99), source, pages: [], revisions: revisions.map((r) => r.ref), attachments: [] }, fixedIds());
    const authors = new Map<PlanRef, string>(revisions.map((r, i) => [r.ref, id(i + 1)]));
    const result = applyImportRevisionSelection({
      pages: planned.pages,
      choices: new Map([['page/p', choice]]),
      identifiers: identifiers.revisions,
      authors,
    });
    for (const entry of result.revisions) ImportPlanSchema.shape.revisions.element.parse(entry);
    return result;
  };
  const three = [
    revision('a', 0, '2026-01-01T00:00:00.000Z'),
    revision('b', 1, '2026-01-02T00:00:00.000Z'),
    revision('c', 2, '2026-01-03T00:00:00.000Z', { current: true }),
  ];

  it('numbers every selected revision and chains its parent', () => {
    const { revisions, pages } = select('all', three, null);
    expect(revisions.map((r) => r.selected && [r.sequence, r.sourceOrdinal, r.parentRevisionId !== null])).toEqual([
      [1, 0, false],
      [2, 1, true],
      [3, 2, true],
    ]);
    expect(revisions[2]).toMatchObject({ parentRevisionId: revisions[1].selected && revisions[1].revisionId });
    expect(pages).toEqual([expect.objectContaining({ createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-03T00:00:00.000Z', lastUpdateUserId: id(3) })]);
  });

  it('keeps only the current revision and leaves excluded ones without any reserved value', () => {
    const { revisions, pages } = select('current-only', three, '2025-12-01T00:00:00.000Z');
    expect(revisions[0]).toEqual({ ref: 'revision/a', pageRef: 'page/p', sourceOrdinal: 0, selected: false });
    expect(revisions[2]).toMatchObject({ sequence: 1, parentRevisionId: null, sourceOrdinal: 2 });
    expect(pages[0]).toMatchObject({ createdAt: '2025-12-01T00:00:00.000Z', currentRevisionId: revisions[2].selected && revisions[2].revisionId });
  });

  it('gives a helper revision the execution time and no source ordinal', () => {
    const helper = revision('h', 0, null, { ref: 'helper/revision/root', current: true, bodyConversion: 'helper' });
    const { revisions } = select('all', [helper], null);
    expect(revisions[0]).toMatchObject({ sourceOrdinal: null, sequence: 1, createdAt: EXECUTION_AT, dateKnown: true });
  });

  it('classifies empty and whitespace bodies', () => {
    expect(classifyImportBody('')).toMatchObject({ bodyConversion: 'empty', sourceBodyBytes: 0 });
    expect(classifyImportBody(' \n\t')).toMatchObject({ bodyConversion: 'whitespace', sourceBodyBytes: 3 });
    expect(classifyImportBody(' é ')).toEqual({ bodyConversion: 'none', sourceBodyBytes: 4, sourceBodyDigest: sha256Hex(Buffer.from(' é ')) });
  });
});

describe('plan allocation: identifiers (AC-17)', () => {
  const allocate = () =>
    allocateImportIdentifiers(
      {
        runId: id(99),
        source,
        pages: ['page/b', 'page/a', 'helper/root'],
        revisions: ['revision/r2', 'revision/r1'],
        attachments: [{ ref: 'attachment/x', pageRef: 'page/a', filename: 'dir\\sub/ photo.png ' }],
      },
      fixedIds(),
    );

  it('allocates distinct values and keys built from the run and the target', () => {
    const { pages, revisions, attachments } = allocate();
    const page = pages.get('page/a');
    expect(page).toMatchObject({
      creationKey: `import-v1:${id(99)}:creation:${page?.pageId}`,
      internalPath: `/_crowi-internal/creation/${page?.pageId}`,
      policy: { pageRef: 'page/a', idempotencyKey: `import-v1:${id(99)}:policy:${page?.policy.policyId}` },
    });
    const rev = revisions.get('revision/r1');
    expect(rev?.revisionKey).toBe(`import-v1:${id(99)}:revision:${rev?.revisionId}`);
    const attachment = attachments.get('attachment/x');
    expect(attachment).toMatchObject({
      recordKey: `import-v1:${id(99)}:attachment-record:${attachment?.attachmentId}`,
      fileName: 'photo.png',
      originalName: 'photo.png',
      originalNameDigest: sha256Hex(Buffer.from('dir\\sub/ photo.png ')),
      blobKey: `attachment/${page?.pageId}/${attachment?.attachmentId}`,
    });
    expect(attachment?.derivativeKeys).toHaveLength(3);

    const values = [...pages.values()].flatMap((p) => [
      p.pageId,
      p.creationId,
      p.policy.policyId,
      p.policy.headRevision,
      p.policy.manifestId,
      p.policy.operationId,
    ]);
    values.push(
      ...[...revisions.values()].flatMap((r) => [r.revisionId, r.stageId, r.historyEntryId, r.historyOperationId]),
      attachment?.attachmentId as string,
    );
    expect(new Set(values).size).toBe(values.length);
    expect(allocate()).toEqual({ pages, revisions, attachments });
  });

  it.each(['', '  ', '.', '..', 'a/', 'bad\u0007', 'x\u200by', `${'a'.repeat(256)}.png`])('replaces the unsafe file name %j', (filename) => {
    const digest = sourceRefDigest(qualifyRef(source, 'attachment/x'));
    expect(deriveImportAttachmentKeys({ pageId: id(1), attachmentId: id(2), filename, sourceRefDigest: digest }).fileName).toBe(
      `attachment-${digest.slice(0, 16)}`,
    );
  });

  const collected = () =>
    collectAllocatedIdentities({
      runId: id(99),
      people: [
        {
          ref: 'person/a',
          claimCollisionUserIds: [],
          originalUsernameDigest: null,
          step: { kind: 'person.create', userId: id(1), sourceRefDigest: 'd', username: 'a', name: 'A', auditOperationId: id(2) },
          syntheticEmail: 'a@import.invalid',
          reason: 'missing',
        },
      ],
      roles: [
        {
          ref: 'role/r',
          step: {
            kind: 'role.create',
            roleId: id(3),
            stateRevision: id(4),
            displayName: 'R',
            normalizedName: 'r',
            description: '',
            color: null,
            order: '0',
            operationId: id(5),
            idempotencyKey: 'role-key',
          },
          reason: 'retained',
          originalNameDigest: 'd',
        },
      ],
      memberships: [{ step: { operationId: id(6), idempotencyKey: 'member-key' } } as never],
      pages: [{ pageId: id(7), creationId: id(8) }],
      revisions: [
        { ref: 'revision/x', pageRef: 'page/p', sourceOrdinal: 0, selected: false },
        { selected: true, revisionId: id(9), stageId: id(10), historyOperationId: 'uuid', historyEntryId: id(11) } as never,
      ],
      policySlots: [{ pageRef: 'page/p', policyId: id(12), headRevision: id(13), manifestId: id(14), operationId: id(15), idempotencyKey: 'policy-key' }],
      attachments: [{ attachmentId: id(16) }],
    });

  it('collects every identity the plan creates, with the operation identities of each command', () => {
    const identities = collected();
    expect(identities.map((identity) => identity.kind)).toEqual([
      'user',
      'audit-operation',
      'role',
      'operation',
      'operation',
      'page',
      'creation',
      'revision',
      'stage',
      'history-operation',
      'history-entry',
      'policy',
      'manifest',
      'operation',
      'attachment',
    ]);
    expect(
      identities
        .filter((identity): identity is Extract<AllocatedIdentity, { kind: 'operation' }> => identity.kind === 'operation')
        .map((i) => [i.command, i.actorKey]),
    ).toEqual([
      ['import.roles.create', `system-import:${id(99)}`],
      ['import.roles.members.add', `system-import:${id(99)}`],
      [IMPORT_POLICY_CREATE_COMMAND, `system-import:${id(99)}`],
    ]);
    expect(identities.find((identity) => identity.kind === 'manifest')).toEqual({ kind: 'manifest', id: id(14), policyId: id(12), policyRevision: id(13) });
  });

  it('stops on a collision the reader reports, naming the ids', async () => {
    const identities = collected();
    const absent = { checkAllocatedIds: jest.fn().mockResolvedValue([]) };
    await expect(assertAllocatedIdsAbsent(identities, absent, [id(4)])).resolves.toBeNull();
    const taken = { checkAllocatedIds: jest.fn().mockResolvedValue([identities[2], identities[0]]) };
    await expect(assertAllocatedIdsAbsent(identities, taken, [])).resolves.toMatchObject({ code: 'identity-taken', targetIds: [id(1), id(3)] });
  });

  it('stops on a value used twice in the plan, state and head revisions included', async () => {
    const reader = { checkAllocatedIds: jest.fn().mockResolvedValue([]) };
    for (const [identities, revisions, value] of [
      [collected(), [id(7)], id(7)],
      [[...collected(), { kind: 'page' as const, id: id(13) }], [], id(13)],
      [[...collected(), { kind: 'operation' as const, id: id(2), actorKey: 'a', command: 'c', idempotencyKey: 'k' }], [], id(2)],
    ] as const) {
      await expect(assertAllocatedIdsAbsent(identities, reader, revisions)).resolves.toMatchObject({ code: 'identity-taken', targetIds: [value] });
    }
    expect(reader.checkAllocatedIds).not.toHaveBeenCalled();
  });
});
