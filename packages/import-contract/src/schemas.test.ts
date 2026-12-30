import { canonicalJson, type JsonValue, parseCanonicalJson } from './canonical-json';
import { IMPORT_LIMITS } from './limits';
import {
  assertRecord,
  BundleManifestSchema,
  HistoricalRevisionAccessSchema,
  ImportCheckpointSchema,
  ImportDiagnosticSchema,
  ImportExpectedAccessSchema,
  ImportRecordSchema,
  LinkRecordSchema,
  PageRecordSchema,
  PolicyRecordSchema,
  PreparationCheckpointSchema,
  RevisionRecordSchema,
} from './schemas';
import { encodeBundleRef, STREAM_KINDS, streamPath } from './source-ref';
import { attachment, completion, diagnostic, link, otherRecords, page, person, revision, sha, source } from './test-fixtures';

const DIGEST = sha('x');
const EMPTY = sha('');

function manifest() {
  const selection = { all: true };
  const done = completion({ zeroWork: true });
  return {
    schemaVersion: '1.0',
    requiredFeatures: [] as string[],
    source,
    extraction: {
      selection,
      selectionDigest: sha(canonicalJson(selection, 100)),
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: done.finishedAt,
      checkpointSupport: 'resumable',
      acknowledgedCheckpoints: 0,
      zeroWork: true,
      consistency: { ...done.capabilities.consistency, gaps: [] },
      decisions: [] as unknown[],
    },
    capabilities: done.capabilities,
    streams: STREAM_KINDS.map((kind) => ({ kind, path: streamPath(kind), size: 0, sha256: EMPTY, count: 0 })),
    blobs: [] as { sha256: string; size: number }[],
    extensions: {} as Record<string, unknown>,
  };
}

type Manifest = ReturnType<typeof manifest>;
const changed = <T>(base: T, change: (value: T) => void): T => {
  const copy = structuredClone(base);
  change(copy);
  return copy;
};
const withoutKey = (value: object, key: string): object => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
const issueCodes = (result: { success: boolean; error?: { issues: { code: string; path: PropertyKey[]; params?: unknown }[] } }) => result.error?.issues ?? [];

describe('BundleManifestSchema', () => {
  it('accepts a zero-work manifest and keeps optional extensions', () => {
    const value = changed(manifest(), (m) => {
      m.extensions = { 'vendor.note': { any: ['thing'] } };
    });
    expect(BundleManifestSchema.safeParse(value).success).toBe(true);
  });

  it.each<[string, (m: Manifest) => void]>([
    ['version 1.1', (m) => (m.schemaVersion = '1.1')],
    ['version 2.0', (m) => (m.schemaVersion = '2.0')],
    ['an unknown required feature', (m) => (m.requiredFeatures = ['future.thing'])],
    ['a malformed extension name', (m) => (m.extensions = { Bad: 1 })],
    ['an unknown top-level key', (m) => Object.assign(m, { complete: true })],
    ['an unknown nested key', (m) => Object.assign(m.extraction.consistency, { extra: 1 })],
    ['an unknown capability key', (m) => Object.assign(m.capabilities.pages, { password: 'x' })],
    ['an impossible date', (m) => (m.extraction.startedAt = '2026-02-30T00:00:00.000Z')],
    ['a date without milliseconds', (m) => (m.extraction.startedAt = '2026-01-01T00:00:00Z')],
    ['a finish before the start', (m) => (m.extraction.finishedAt = '2025-01-01T00:00:00.000Z')],
    ['a wrong selection digest', (m) => (m.extraction.selectionDigest = DIGEST)],
    ['a different checkpoint support', (m) => (m.extraction.checkpointSupport = 'none')],
    ['a different consistency', (m) => (m.extraction.consistency.snapshot = 'unknown')],
    ['point-in-time without a basis', (m) => (m.extraction.consistency.snapshot = m.capabilities.consistency.snapshot = 'point-in-time')],
    ['zeroWork with records', (m) => Object.assign(m.streams[0], { size: 1, count: 1, sha256: DIGEST })],
    ['resumable work without a checkpoint', (m) => (m.extraction.zeroWork = false)],
    [
      'no checkpoint support with acknowledgements',
      (m) => {
        m.extraction.checkpointSupport = m.capabilities.checkpoint = 'none';
        m.extraction.acknowledgedCheckpoints = 1;
      },
    ],
    ['streams out of order', (m) => m.streams.reverse()],
    ['a traversing stream path', (m) => (m.streams[0].path = '../outside')],
    ['an empty stream with the wrong digest', (m) => (m.streams[0].sha256 = DIGEST)],
    [
      'unsorted blobs',
      (m) =>
        (m.blobs = [
          { sha256: 'b'.repeat(64), size: 1 },
          { sha256: 'a'.repeat(64), size: 1 },
        ]),
    ],
    ['a duplicated decision', (m) => (m.extraction.decisions = new Array(2).fill({ diagnostic: 'd', action: 'accept-conversion-loss', reason: 'r' }))],
    ['a blank decision reason', (m) => (m.extraction.decisions = [{ diagnostic: 'd', action: 'accept-conversion-loss', reason: ' ' }])],
  ])('rejects %s', (_name, change) => {
    expect(BundleManifestSchema.safeParse(changed(manifest(), change)).success).toBe(false);
  });
});

describe('record schemas', () => {
  const blob = { sha256: DIGEST, size: 1 };

  it('accepts one record of every kind', () => {
    const records = [person(), page(), revision(), link('p1-0', 0, 2), attachment(blob), diagnostic(), ...otherRecords()];
    expect(records.map((r) => r.kind).sort()).toEqual([...STREAM_KINDS].sort());
    for (const record of records) expect(ImportRecordSchema.safeParse(record).success).toBe(true);
  });

  it.each<[string, object]>([
    ['an unknown key', { ...person(), passwordHash: 'x' }],
    ['a nested unknown key', { ...page(), historyOrder: { kind: 'source-evidence', evidence: ['x'], extra: 1 } }],
    ['a ref of another kind', { ...person(), ref: encodeBundleRef('role', 'a') }],
    ['a non-canonical ref', { ...person(), ref: 'person/%41' }],
    ['an omitted email without a reason', withoutKey(person(), 'email')],
    ['an omitted username without a reason', withoutKey(person(), 'username')],
    ['a missing parent with a parent ref', { ...page(), parentMissing: true, parent: encodeBundleRef('page', 'x') }],
    ['history evidence that is empty', { ...page(), historyAccessEvidence: [] }],
    ['history order without evidence', { ...page(), historyOrder: { kind: 'source-evidence', evidence: [] } }],
    ['an accepted conversion without a diagnostic', { ...page(), historyOrder: { kind: 'accepted-conversion', evidence: ['x'] } }],
    ['dateKnown without a date', { ...revision(), dateKnown: true }],
    ['a wrong body hash', { ...revision(), bodySha256: DIGEST }],
    ['historical access on the current revision', { ...revision(), historicalAccess: { coverage: 'partial', expectedAccess: null, evidence: [] } }],
    ['a past revision without historical access', { ...revision('p1', 0, false), historicalAccess: null }],
    [
      'complete historical access without evidence',
      {
        ...revision('p1', 0, false),
        historicalAccess: { coverage: 'complete', expectedAccess: { everyone: 'none', anonymous: 'none', linkClaimant: 'none', principals: [] }, evidence: [] },
      },
    ],
    ['an unknown coverage', { ...otherRecords()[2], coverage: 'some' }],
    ['a deny binding for everyone', { ...otherRecords()[2], mode: 'explicit', bindings: [{ principal: 'everyone', level: 'none' }] }],
    [
      'a duplicated principal binding',
      {
        ...otherRecords()[2],
        mode: 'explicit',
        bindings: [
          { principal: 'person', ref: encodeBundleRef('person', 'a'), level: 'read' },
          { principal: 'person', ref: encodeBundleRef('person', 'a'), level: 'edit' },
        ],
      },
    ],
    ['bindings on an inherit policy', { ...otherRecords()[2], bindings: [{ principal: 'everyone', level: 'read' }] }],
    ['a complete policy with unknown access', { ...otherRecords()[2], coverage: 'complete', evidence: ['x'] }],
    ['an absent policy without a loss', { ...otherRecords()[2], coverage: 'absent', mode: 'explicit' }],
    ['a complete attachment without evidence', { ...attachment(blob), accessEvidence: [] }],
    ['an unknown permission level', { ...otherRecords()[2], mode: 'explicit', bindings: [{ principal: 'everyone', level: 'admin' }] }],
  ])('rejects %s', (_name, value) => {
    expect(ImportRecordSchema.safeParse(value).success).toBe(false);
  });

  it('represents different viewers of different past revisions', () => {
    const access = (id: string) => ({
      coverage: 'complete',
      evidence: ['source log'],
      expectedAccess: {
        everyone: 'none',
        anonymous: 'none',
        linkClaimant: 'none',
        principals: [{ principal: 'person', ref: encodeBundleRef('person', id), level: 'read' }],
      },
    });
    for (const [ordinal, id] of [
      [0, 'alice'],
      [1, 'bob'],
    ] as const) {
      expect(RevisionRecordSchema.safeParse({ ...revision('p1', ordinal, false), historicalAccess: access(id) }).success).toBe(true);
    }
    expect(HistoricalRevisionAccessSchema.safeParse({ coverage: 'absent', expectedAccess: access('a').expectedAccess, evidence: [] }).success).toBe(false);
    expect(ImportExpectedAccessSchema.safeParse(access('alice').expectedAccess).success).toBe(true);
  });
});

describe('diagnostics', () => {
  const entity = { scope: 'entity' as const, sourceRef: encodeBundleRef('page', 'p1') };
  const needsDecision = { severity: 'warning' as const, disposition: 'requires-decision' as const, decisionScope: 'target-plan' as const };
  const omitted = {
    ...entity,
    ...needsDecision,
    subject: 'omitted-page-data' as const,
    omittedDataKind: 'comment',
    information: 'missing' as const,
    conversion: { kind: 'lost' as const, policy: 'not imported' },
  };
  const order = {
    ...entity,
    severity: 'blocking' as const,
    disposition: 'blocking' as const,
    decisionScope: 'extraction-loss' as const,
    subject: 'history-order' as const,
    information: 'transformed' as const,
    conversion: { kind: 'static' as const, policy: 'ties by source id' },
  };
  const macro = {
    ...needsDecision,
    scope: 'entity' as const,
    sourceRef: encodeBundleRef('revision', 'p1-0'),
    subject: 'body-conversion' as const,
    information: 'missing' as const,
    sourceLocation: 'block 3',
    conversion: { kind: 'unsupported' as const, policy: 'kept the plain text' },
  };
  const info = { severity: 'info' as const, disposition: 'info' as const, decisionScope: 'none' as const };

  it.each([
    ['omitted comments', omitted],
    ['omitted data over the whole selection', { ...omitted, scope: 'selection' as const, sourceRef: undefined, sourceLocation: 'space ABC' }],
    ['a history order conversion', order],
    ['an unsupported macro', macro],
    ['a narrower history', { ...entity, ...needsDecision, subject: 'history-access' as const }],
    ['a body that could not be read', { ...macro, severity: 'blocking' as const, disposition: 'blocking' as const, decisionScope: 'none' as const }],
  ])('accepts %s', (_name, overrides) => {
    const value = JSON.parse(JSON.stringify(diagnostic(overrides)));
    expect(issueCodes(ImportDiagnosticSchema.safeParse(value))).toEqual([]);
  });

  it.each<[string, object]>([
    ['info that is blocking', { severity: 'blocking' }],
    ['requires-decision without the target plan', { severity: 'warning', disposition: 'requires-decision' }],
    ['blocking without blocking severity', { disposition: 'blocking' }],
    ['an entity scope without a ref', { scope: 'entity' }],
    ['a selection scope with a ref', { sourceRef: entity.sourceRef }],
    ['a location without a revision', { ...entity, location: { start: 0, end: 1, unit: 'utf16' } }],
    ['omitted data of one revision', { ...omitted, sourceRef: encodeBundleRef('revision', 'p1-0') }],
    ['info about comments', { ...omitted, ...info }],
    ['info about a tag without a kind', { ...omitted, ...info, omittedDataKind: undefined }],
    ['info about reactions', { ...omitted, ...info, omittedDataKind: 'reaction' }],
    ['info about watches', { ...omitted, ...info, omittedDataKind: 'watch' }],
    ['info about an unsupported macro', { ...macro, ...info }],
    ['info about a static conversion', { ...macro, ...info, information: 'transformed', conversion: { kind: 'static', policy: 'p' } }],
    ['a loss without a scope ref', { ...omitted, scope: 'selection', sourceRef: undefined }],
    ['a static conversion marked missing', { ...macro, conversion: { kind: 'static', policy: 'p' } }],
    ['a blank conversion policy', { ...macro, conversion: { kind: 'lost', policy: ' ' } }],
    ['a macro without a source location', { ...macro, sourceLocation: undefined }],
    ['a body loss settled at extraction', { ...macro, severity: 'blocking', disposition: 'blocking', decisionScope: 'extraction-loss' }],
    ['a body loss without a conversion', { ...macro, conversion: undefined }],
    ['a body loss called preserved', { ...macro, conversion: { kind: 'preserved', policy: 'p' } }],
    ['a body loss over the selection', { ...macro, scope: 'selection', sourceRef: undefined }],
    ['a body loss on a page', { ...macro, sourceRef: entity.sourceRef }],
    ['a data kind on another subject', { omittedDataKind: 'tag' }],
    ['an order conversion that only needs a decision', { ...order, ...needsDecision }],
    ['an order conversion without blocking scope', { ...order, decisionScope: 'none' }],
    [
      'a permission change accepted as a loss',
      { ...entity, subject: 'permission', severity: 'blocking', disposition: 'blocking', decisionScope: 'extraction-loss' },
    ],
    ['a malformed code', { code: 'import.one' }],
  ])('rejects %s', (_name, overrides) => {
    const value = JSON.parse(JSON.stringify(diagnostic(overrides as never)));
    expect(ImportDiagnosticSchema.safeParse(value).success).toBe(false);
  });
});

describe('link records', () => {
  const base = link('p1-0', 3, 7);

  it.each([
    ['a source link', { type: 'source', ref: encodeBundleRef('attachment', 'f') }],
    ['an external link', { type: 'external', url: 'mailto:a@example.com' }],
    ['an unresolved link', { type: 'unresolved', diagnostic: 'd' }],
  ])('accepts %s', (_name, classification) => {
    expect(LinkRecordSchema.safeParse({ ...base, classification }).success).toBe(true);
  });

  it('keeps anchor, query and fragment as raw components', () => {
    const value = { ...base, destination: { raw: '#top', query: '', fragment: 'top' }, classification: { type: 'source', ref: encodeBundleRef('page', 'p1') } };
    expect(LinkRecordSchema.safeParse(value).success).toBe(true);
  });

  it.each<[string, object]>([
    ['a relative external URL', { classification: { type: 'external', url: '/a/b' } }],
    ['a role as a source target', { classification: { type: 'source', ref: encodeBundleRef('role', 'r') } }],
    ['an empty range', { location: { start: 3, end: 3, unit: 'utf16' }, expectedText: '' }],
    ['another unit', { location: { start: 3, end: 7, unit: 'byte' } }],
    ['text of another length', { expectedText: 'abc' }],
    ['a ref of another kind', { revision: encodeBundleRef('page', 'p1') }],
  ])('rejects %s', (_name, overrides) => {
    expect(LinkRecordSchema.safeParse({ ...base, ...overrides }).success).toBe(false);
  });
});

describe('schema limits', () => {
  const onlyIssue = (result: Parameters<typeof issueCodes>[0]) => {
    const issues = issueCodes(result);
    expect(issues).toHaveLength(1);
    return (issues[0].params as { code: string }).code;
  };

  it('bounds paths, checkpoint state and diagnostic messages', () => {
    const parsePage = (pathCandidate: string[]) => PageRecordSchema.safeParse({ ...page(), pathCandidate }).success;
    expect(parsePage(['a'.repeat(255)])).toBe(true);
    expect(parsePage(['a'.repeat(256)])).toBe(false);
    expect(parsePage(['a'.repeat(255), 'b'.repeat(255), 'c'.repeat(255), 'd'.repeat(255)])).toBe(true);
    expect(parsePage(['a'.repeat(255), 'b'.repeat(255), 'c'.repeat(255), 'd'.repeat(255), 'e'])).toBe(false);

    const message = (length: number) => ImportDiagnosticSchema.safeParse(diagnostic({ message: 'a'.repeat(length) })).success;
    expect(message(IMPORT_LIMITS.diagnosticMessageBytes)).toBe(true);
    expect(message(IMPORT_LIMITS.diagnosticMessageBytes + 1)).toBe(false);

    const state = (length: number) => ImportCheckpointSchema.safeParse({ version: 1, adapter: source.adapter, state: 'a'.repeat(length) }).success;
    expect(state(IMPORT_LIMITS.checkpointStateBytes - 2)).toBe(true);
    expect(state(IMPORT_LIMITS.checkpointStateBytes - 1)).toBe(false);

    const selection = changed(manifest(), (m) => {
      m.extraction.selection = 'a'.repeat(IMPORT_LIMITS.selectionBytes) as never;
    });
    expect(BundleManifestSchema.safeParse(selection).success).toBe(false);
  });

  it('refuses a too-large evidence array with a single issue before walking it', () => {
    const value = { ...page(), historyAccessEvidence: new Array(IMPORT_LIMITS.jsonNodes + 1).fill(1) };
    expect(onlyIssue(PageRecordSchema.safeParse(value))).toBe('import.bound.exceeded');
  });

  it('reports many type errors within the limit with a safe code', () => {
    const value = { ...page(), historyAccessEvidence: new Array(1000).fill(1) };
    expect(() => assertRecord('page', value)).toThrow(
      expect.objectContaining({ code: 'import.bundle.invalid_schema', context: { field: 'historyAccessEvidence' } }),
    );
  });

  it('accepts a manifest and checkpoint of 9,000 blobs under the manifest node limit', () => {
    const blobs = Array.from({ length: 9000 }, (_, i) => ({ sha256: i.toString(16).padStart(64, '0'), size: 1 }));
    const large = changed(manifest(), (m) => {
      m.blobs = blobs;
      m.extraction.zeroWork = false;
      m.extraction.acknowledgedCheckpoints = 1;
    });
    const payload = {
      payload: {
        version: 1,
        input: { source, selection: {}, startedAt: large.extraction.startedAt, checkpointSupport: 'resumable', requiredFeatures: [], extensions: {} },
        selectionDigest: sha('{}'),
        checkpoint: { version: 1, adapter: source.adapter, state: null },
        streams: large.streams,
        blobs,
        acknowledgedCheckpoints: 1,
      },
      checksum: DIGEST,
    };
    const bytes = canonicalJson(large as unknown as JsonValue, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.manifestJsonNodes);
    expect(bytes.length).toBeLessThan(IMPORT_LIMITS.manifestBytes);
    expect(BundleManifestSchema.safeParse(large).success).toBe(true);
    expect(PreparationCheckpointSchema.safeParse(payload).success).toBe(true);
    expect(() => parseCanonicalJson(bytes, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.manifestJsonNodes)).not.toThrow();
    expect(() => parseCanonicalJson(bytes, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.jsonNodes)).toThrow(
      expect.objectContaining({ code: 'import.bound.exceeded' }),
    );
  });

  it('refuses extensions above the manifest node limit with a single issue', () => {
    const value = changed(manifest(), (m) => {
      m.extensions = { big: new Array(IMPORT_LIMITS.manifestJsonNodes).fill(0) };
    });
    expect(onlyIssue(BundleManifestSchema.safeParse(value))).toBe('import.bound.exceeded');
  });

  it('refuses a manifest over 4 MiB by bytes even within the node limit', () => {
    const value = changed(manifest(), (m) => {
      m.blobs = Array.from({ length: 50_000 }, (_, i) => ({ sha256: i.toString(16).padStart(64, '0'), size: 1 }));
    });
    expect(() => canonicalJson(value as unknown as JsonValue, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.manifestJsonNodes)).toThrow(
      expect.objectContaining({ context: { limit: IMPORT_LIMITS.manifestBytes } }),
    );
  });
});
