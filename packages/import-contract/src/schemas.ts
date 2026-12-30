import { z } from 'zod';

import { assertJsonStructure, canonicalJson, type JsonValue, sha256Hex } from './canonical-json';
import { ImportBundleError, type ImportBundleErrorCode, type ImportBundleErrorContext } from './errors';
import { IMPORT_LIMITS } from './limits';
import { type BundleRef, decodeBundleRef, type RefKind, STREAM_KINDS, streamPath } from './source-ref';

export const BUNDLE_SCHEMA_VERSION = '1.0';
export const IMPORT_CONTRACT_VERSION = '1.0';

const FEATURE_NAME = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const EMPTY_SHA256 = sha256Hex(new Uint8Array(0));

type Context = z.core.$RefinementCtx;

function fail(ctx: Context, path: (string | number)[], code: ImportBundleErrorCode = 'import.bundle.invalid_schema', limit?: number): void {
  ctx.addIssue({ code: 'custom', path, params: { code, limit } });
}

function check(ctx: Context, ok: boolean, path: (string | number)[], code?: ImportBundleErrorCode): void {
  if (!ok) fail(ctx, path, code);
}

/** A string whose UTF-8 form is at most `limit` bytes. */
function bounded(limit: number, minimum = 0) {
  return z
    .string()
    .min(minimum)
    .superRefine((value, ctx) => {
      if (Buffer.byteLength(value, 'utf8') > limit) fail(ctx, [], 'import.bound.exceeded', limit);
    });
}

const nonBlank = (limit: number) =>
  bounded(limit, 1).superRefine((value, ctx) => {
    check(ctx, value.trim() !== '', []);
  });

const evidenceItem = bounded(IMPORT_LIMITS.diagnosticMessageBytes);
const evidenceList = z.array(evidenceItem);
const identifier = bounded(IMPORT_LIMITS.refFieldBytes, 1);
const diagnosticId = bounded(IMPORT_LIMITS.refFieldBytes, 1);
const count = z.number().int().nonnegative();

export const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .superRefine((value, ctx) => {
    const time = Date.parse(value);
    check(ctx, !Number.isNaN(time) && new Date(time).toISOString() === value, []);
  });

function refOf<K extends RefKind>(...kinds: K[]) {
  return z
    .custom<BundleRef<K>>((value) => typeof value === 'string')
    .superRefine((value, ctx) => {
      try {
        check(ctx, (kinds as RefKind[]).includes(decodeBundleRef(value).entityKind), [], 'import.ref.invalid');
      } catch (error) {
        fail(ctx, [], error instanceof ImportBundleError ? error.code : 'import.ref.invalid');
      }
    });
}

const anyRef = refOf<RefKind>(...STREAM_KINDS.filter((kind): kind is RefKind => kind !== 'diagnostic'));

/** Opaque JSON: the structural guard of the public schema has already checked the whole tree. */
const opaque = z.custom<JsonValue>((value) => value !== undefined);

function opaqueBounded(limit: number) {
  return opaque.superRefine((value, ctx) => {
    try {
      canonicalJson(value, limit, IMPORT_LIMITS.manifestJsonNodes);
    } catch {
      fail(ctx, [], 'import.bound.exceeded', limit);
    }
  });
}

const requiredFeatures = z.array(z.string().regex(FEATURE_NAME)).superRefine((features, ctx) => {
  // Version 1.0 defines no features, so every name is unknown.
  if (features.length > 0) fail(ctx, [], 'import.bundle.unknown_required_feature');
});

const extensions = z
  .custom<Record<string, JsonValue>>((value) => typeof value === 'object' && value !== null && !Array.isArray(value))
  .superRefine((value, ctx) => {
    for (const key in value) {
      if (!FEATURE_NAME.test(key)) return fail(ctx, []);
    }
  });

const coverage = z.enum(['absent', 'partial', 'complete']);
const historyCoverage = z.enum(['unavailable', 'current-only', 'available']);
const historyAccess = z.enum(['same-as-page', 'narrower', 'unknown']);
const snapshotConsistency = z.enum(['point-in-time', 'cursor-consistent', 'best-effort', 'unknown']);
const checkpointSupport = z.enum(['resumable', 'none']);
const permissionLevel = z.enum(['none', 'read', 'comment', 'edit', 'manage']);
const grantLevel = z.enum(['read', 'comment', 'edit', 'manage']);

const adapterRaw = z.strictObject({ name: identifier, version: identifier });

const sourceRaw = z.strictObject({
  kind: identifier,
  instance: identifier,
  dataset: identifier,
  adapter: adapterRaw,
  contractVersion: z.literal(IMPORT_CONTRACT_VERSION),
});

const capabilitiesRaw = z.strictObject({
  pages: z.strictObject({ permissions: coverage, history: historyCoverage }),
  attachments: z.strictObject({ permissions: coverage, evidence: evidenceList.optional() }),
  consistency: z.strictObject({ snapshot: snapshotConsistency, basis: evidenceList }),
  checkpoint: checkpointSupport,
});

const streamDescriptorRaw = z
  .strictObject({ kind: z.enum(STREAM_KINDS), path: z.string(), size: count, sha256: DigestSchema, count })
  .superRefine((value, ctx) => {
    check(ctx, value.path === streamPath(value.kind), ['path']);
    check(ctx, (value.size === 0) === (value.count === 0), ['count'], 'import.bundle.count_mismatch');
    if (value.size === 0) check(ctx, value.sha256 === EMPTY_SHA256, ['sha256'], 'import.bundle.digest_mismatch');
  });

const blobDescriptorRaw = z.strictObject({
  sha256: DigestSchema,
  size: count.superRefine((value, ctx) => {
    if (value > IMPORT_LIMITS.blobBytes) fail(ctx, [], 'import.bound.exceeded', IMPORT_LIMITS.blobBytes);
  }),
});

const extractionDecisionRaw = z.strictObject({
  diagnostic: diagnosticId,
  action: z.enum(['exclude-from-selection', 'accept-conversion-loss', 'accept-ordering-conversion']),
  reason: nonBlank(IMPORT_LIMITS.diagnosticMessageBytes),
});

const decisionList = z.array(extractionDecisionRaw).superRefine((decisions, ctx) => {
  check(ctx, new Set(decisions.map((d) => d.diagnostic)).size === decisions.length, []);
});

const streamList = z.array(streamDescriptorRaw).superRefine((streams, ctx) => {
  check(ctx, streams.length === STREAM_KINDS.length && streams.every((s, i) => s.kind === STREAM_KINDS[i]), []);
});

const blobList = z.array(blobDescriptorRaw).superRefine((blobs, ctx) => {
  check(
    ctx,
    blobs.every((blob, i) => i === 0 || blobs[i - 1].sha256 < blob.sha256),
    [],
  );
});

const extractionRaw = z.strictObject({
  selection: opaqueBounded(IMPORT_LIMITS.selectionBytes),
  selectionDigest: DigestSchema,
  startedAt: dateString,
  finishedAt: dateString,
  checkpointSupport,
  acknowledgedCheckpoints: count,
  zeroWork: z.boolean(),
  consistency: z.strictObject({ snapshot: snapshotConsistency, basis: evidenceList, gaps: z.array(diagnosticId) }),
  decisions: decisionList,
});

export const selectionDigestOf = (selection: JsonValue): string =>
  sha256Hex(canonicalJson(selection, IMPORT_LIMITS.selectionBytes, IMPORT_LIMITS.manifestJsonNodes));

const manifestRaw = z
  .strictObject({
    schemaVersion: z.literal(BUNDLE_SCHEMA_VERSION),
    requiredFeatures,
    source: sourceRaw,
    extraction: extractionRaw,
    capabilities: capabilitiesRaw,
    streams: streamList,
    blobs: blobList,
    extensions,
  })
  .superRefine((manifest, ctx) => {
    const { extraction, capabilities, streams, blobs } = manifest;
    check(ctx, extraction.finishedAt >= extraction.startedAt, ['extraction', 'finishedAt']);
    try {
      check(ctx, selectionDigestOf(extraction.selection) === extraction.selectionDigest, ['extraction', 'selectionDigest'], 'import.bundle.digest_mismatch');
    } catch {
      // An oversized selection is already reported on the field itself.
    }
    check(ctx, extraction.checkpointSupport === capabilities.checkpoint, ['extraction', 'checkpointSupport']);
    const { snapshot, basis } = extraction.consistency;
    check(ctx, snapshot === capabilities.consistency.snapshot, ['extraction', 'consistency']);
    check(ctx, basis.length === capabilities.consistency.basis.length && basis.every((item, i) => item === capabilities.consistency.basis[i]), [
      'extraction',
      'consistency',
    ]);
    if (snapshot === 'point-in-time' || snapshot === 'cursor-consistent') check(ctx, basis.length > 0, ['extraction', 'consistency', 'basis']);
    if (extraction.zeroWork) {
      check(ctx, blobs.length === 0 && streams.every((s) => s.kind === 'diagnostic' || s.count === 0), ['extraction', 'zeroWork']);
    }
    const acknowledged = extraction.acknowledgedCheckpoints;
    check(ctx, extraction.checkpointSupport === 'resumable' ? acknowledged >= 1 || extraction.zeroWork : acknowledged === 0, [
      'extraction',
      'acknowledgedCheckpoints',
    ]);
  });

const manifestInputRaw = z.strictObject({
  source: sourceRaw,
  selection: opaqueBounded(IMPORT_LIMITS.selectionBytes),
  startedAt: dateString,
  checkpointSupport,
  requiredFeatures,
  extensions,
});

const completionRaw = z.strictObject({
  finishedAt: dateString,
  capabilities: capabilitiesRaw,
  gaps: z.array(diagnosticId),
  decisions: decisionList,
  zeroWork: z.boolean(),
});

const personRefSchema = refOf('person');
const roleRefSchema = refOf('role');
const pageRefSchema = refOf('page');
const revisionRefSchema = refOf('revision');

const permissionBindingRaw = z.discriminatedUnion('principal', [
  z.strictObject({ principal: z.literal('person'), ref: personRefSchema, level: permissionLevel }),
  z.strictObject({ principal: z.literal('role'), ref: roleRefSchema, level: grantLevel }),
  z.strictObject({ principal: z.literal('everyone'), level: grantLevel }),
]);

const principalList = z
  .array(
    z.discriminatedUnion('principal', [
      z.strictObject({ principal: z.literal('person'), ref: personRefSchema, level: permissionLevel }),
      z.strictObject({ principal: z.literal('role'), ref: roleRefSchema, level: permissionLevel }),
    ]),
  )
  .superRefine((principals, ctx) => {
    check(ctx, new Set(principals.map((p) => p.ref)).size === principals.length, []);
  });

const expectedAccessRaw = z.strictObject({
  everyone: permissionLevel.nullable(),
  anonymous: permissionLevel.nullable(),
  linkClaimant: permissionLevel.nullable(),
  principals: principalList,
});

type ExpectedAccessValue = z.infer<typeof expectedAccessRaw>;

/** The rules a policy and a historical revision access share. */
function checkAccess(ctx: Context, value: { coverage: string; expectedAccess: ExpectedAccessValue | null; evidence: string[] }): void {
  const expected = value.expectedAccess;
  if (value.coverage === 'complete') {
    check(ctx, expected !== null && expected.everyone !== null && expected.anonymous !== null && expected.linkClaimant !== null, ['expectedAccess']);
    check(ctx, value.evidence.length > 0, ['evidence']);
  }
  if (value.coverage === 'absent') check(ctx, expected === null, ['expectedAccess']);
}

const historicalAccessRaw = z
  .strictObject({ coverage, expectedAccess: expectedAccessRaw.nullable(), evidence: evidenceList })
  .superRefine((value, ctx) => checkAccess(ctx, value));

const historyOrderRaw = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('source-evidence'), evidence: evidenceList.min(1) }),
  z.strictObject({ kind: z.literal('accepted-conversion'), evidence: evidenceList.min(1), diagnostic: diagnosticId }),
]);

const bodyLocationRaw = z.strictObject({ start: count, end: count, unit: z.literal('utf16') }).superRefine((value, ctx) => {
  check(ctx, value.start < value.end, ['end']);
});

const linkDestinationRaw = z.strictObject({ raw: z.string(), query: z.string().nullable(), fragment: z.string().nullable() });

const linkClassificationRaw = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('source'), ref: refOf('page', 'attachment', 'person') }),
  z.strictObject({ type: z.literal('external'), url: z.string().regex(/^[A-Za-z][A-Za-z0-9+.-]*:/) }),
  z.strictObject({ type: z.literal('unresolved'), diagnostic: diagnosticId }),
]);

const personRaw = z
  .strictObject({
    kind: z.literal('person'),
    ref: personRefSchema,
    displayName: z.string(),
    email: z.string().optional(),
    username: z.string().optional(),
    missingAttributes: z.array(z.strictObject({ field: z.enum(['displayName', 'email', 'username']), reason: bounded(IMPORT_LIMITS.diagnosticMessageBytes) })),
  })
  .superRefine((person, ctx) => {
    for (const field of ['email', 'username'] as const) {
      if (person[field] === undefined)
        check(
          ctx,
          person.missingAttributes.some((m) => m.field === field),
          ['missingAttributes'],
        );
    }
  });

const roleRaw = z.strictObject({
  kind: z.literal('role'),
  ref: roleRefSchema,
  name: z.string(),
  sourceName: z.string(),
  ownership: z.literal('source-static'),
  synthetic: z.boolean(),
});

const roleMembershipRaw = z.strictObject({
  kind: z.literal('roleMembership'),
  ref: refOf('roleMembership'),
  role: roleRefSchema,
  person: personRefSchema,
});

const pathCandidate = z
  .array(bounded(IMPORT_LIMITS.pathSegmentBytes))
  .min(1)
  .superRefine((segments, ctx) => {
    const bytes = segments.reduce((sum, segment) => sum + Buffer.byteLength(segment, 'utf8') + 1, 0);
    if (bytes > IMPORT_LIMITS.pathBytes) fail(ctx, [], 'import.bound.exceeded', IMPORT_LIMITS.pathBytes);
  });

const pageRaw = z
  .strictObject({
    kind: z.literal('page'),
    ref: pageRefSchema,
    parent: pageRefSchema.nullable(),
    parentMissing: z.boolean(),
    title: z.string(),
    pathCandidate,
    pageKind: z.enum(['ordinary', 'portal']),
    creator: personRefSchema.nullable(),
    createdAt: dateString.optional(),
    currentRevision: revisionRefSchema,
    historyAccess,
    historyAccessEvidence: evidenceList.min(1),
    historyOrder: historyOrderRaw,
  })
  .superRefine((page, ctx) => {
    if (page.parentMissing) check(ctx, page.parent === null, ['parent']);
  });

const revisionRaw = z
  .strictObject({
    kind: z.literal('revision'),
    ref: revisionRefSchema,
    page: pageRefSchema,
    author: personRefSchema.nullable(),
    ordinal: count,
    date: dateString.nullable(),
    dateKnown: z.boolean(),
    current: z.boolean(),
    body: bounded(IMPORT_LIMITS.bodyBytes),
    bodySha256: DigestSchema,
    historyGap: z.array(diagnosticId).optional(),
    historicalAccess: historicalAccessRaw.nullable(),
  })
  .superRefine((revision, ctx) => {
    check(ctx, revision.current === (revision.historicalAccess === null), ['historicalAccess']);
    check(ctx, revision.dateKnown === (revision.date !== null), ['dateKnown']);
    if (Buffer.byteLength(revision.body, 'utf8') <= IMPORT_LIMITS.bodyBytes) {
      check(ctx, sha256Hex(Buffer.from(revision.body, 'utf8')) === revision.bodySha256, ['bodySha256'], 'import.bundle.digest_mismatch');
    }
  });

const policyRaw = z
  .strictObject({
    kind: z.literal('policy'),
    ref: refOf('policy'),
    subject: refOf('page', 'attachment'),
    coverage,
    mode: z.enum(['inherit', 'explicit']),
    bindings: z.array(permissionBindingRaw),
    evidence: evidenceList,
    losses: z.array(diagnosticId),
    expectedAccess: expectedAccessRaw.nullable(),
  })
  .superRefine((policy, ctx) => {
    checkAccess(ctx, policy);
    const principals = policy.bindings.map((b) => (b.principal === 'everyone' ? 'everyone' : b.ref));
    check(ctx, new Set(principals).size === principals.length, ['bindings']);
    if (policy.mode === 'inherit') check(ctx, policy.bindings.length === 0, ['bindings']);
    if (policy.coverage === 'absent') {
      check(ctx, policy.mode === 'explicit' && policy.bindings.length === 0, ['mode']);
      check(ctx, policy.losses.length > 0, ['losses']);
    }
  });

const attachmentRaw = z
  .strictObject({
    kind: z.literal('attachment'),
    ref: refOf('attachment'),
    page: pageRefSchema,
    author: personRefSchema.nullable(),
    filename: z.string(),
    declaredMime: z.string().nullable(),
    size: blobDescriptorRaw.shape.size,
    sha256: DigestSchema,
    accessCoverage: coverage,
    accessEvidence: evidenceList,
  })
  .superRefine((attachment, ctx) => {
    if (attachment.accessCoverage === 'complete') check(ctx, attachment.accessEvidence.length > 0, ['accessEvidence']);
  });

const linkRaw = z
  .strictObject({
    kind: z.literal('link'),
    ref: refOf('link'),
    revision: revisionRefSchema,
    location: bodyLocationRaw,
    expectedText: z.string(),
    destination: linkDestinationRaw,
    classification: linkClassificationRaw,
  })
  .superRefine((link, ctx) => {
    check(ctx, link.expectedText.length === link.location.end - link.location.start, ['expectedText']);
  });

const diagnosticRaw = z
  .strictObject({
    kind: z.literal('diagnostic'),
    id: diagnosticId,
    code: z.string().regex(/^import\.[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/),
    severity: z.enum(['info', 'warning', 'blocking']),
    sourceRef: anyRef.optional(),
    location: bodyLocationRaw.optional(),
    message: bounded(IMPORT_LIMITS.diagnosticMessageBytes),
    information: z.enum(['missing', 'transformed', 'none']),
    subject: z.enum(['omitted-page-data', 'body-conversion', 'history-order', 'history-access', 'permission', 'link', 'other']),
    scope: z.enum(['entity', 'selection']),
    omittedDataKind: nonBlank(IMPORT_LIMITS.refFieldBytes).optional(),
    sourceLocation: bounded(IMPORT_LIMITS.diagnosticMessageBytes).optional(),
    conversion: z
      .strictObject({
        kind: z.enum(['preserved', 'static', 'lost', 'unsupported', 'unreadable']),
        policy: nonBlank(IMPORT_LIMITS.diagnosticMessageBytes),
      })
      .optional(),
    disposition: z.enum(['info', 'requires-decision', 'blocking']),
    decisionScope: z.enum(['extraction-loss', 'target-plan', 'none']),
  })
  .superRefine((d, ctx) => {
    const combination = {
      info: d.severity !== 'blocking' && d.decisionScope === 'none',
      'requires-decision': d.severity === 'warning' && d.decisionScope === 'target-plan',
      blocking: d.severity === 'blocking' && d.decisionScope !== 'target-plan',
    };
    check(ctx, combination[d.disposition], ['disposition']);

    if (d.scope === 'entity') check(ctx, d.sourceRef !== undefined, ['sourceRef']);
    else check(ctx, d.sourceRef === undefined, ['sourceRef']);
    const refKind = d.sourceRef?.slice(0, d.sourceRef.indexOf('/'));
    if (d.location !== undefined) check(ctx, refKind === 'revision', ['location']);

    const kind = d.conversion?.kind;
    const lossy = kind !== undefined && kind !== 'preserved';
    if (d.information !== 'none' || lossy) check(ctx, d.disposition !== 'info', ['disposition']);
    if (kind === 'static') check(ctx, d.information === 'transformed', ['information']);
    else if (lossy) check(ctx, d.information !== 'none', ['information']);

    const hasSourceLocation = (d.sourceLocation?.trim() ?? '') !== '';
    if (d.subject !== 'omitted-page-data') check(ctx, d.omittedDataKind === undefined, ['omittedDataKind']);
    switch (d.subject) {
      case 'omitted-page-data':
        check(ctx, d.omittedDataKind !== undefined, ['omittedDataKind']);
        check(ctx, d.information === 'missing', ['information']);
        check(ctx, kind === 'lost' || kind === 'unsupported', ['conversion']);
        check(ctx, d.disposition === 'requires-decision', ['disposition']);
        check(ctx, d.scope === 'entity' ? refKind === 'page' : hasSourceLocation, [d.scope === 'entity' ? 'sourceRef' : 'sourceLocation']);
        break;
      case 'body-conversion':
        if (d.information === 'none' && !lossy) break;
        // A body loss is settled by the target plan, never by an extraction
        // decision; a body that could not be read stops the extraction.
        check(ctx, lossy, ['conversion']);
        check(ctx, hasSourceLocation, ['sourceLocation']);
        if (d.disposition === 'requires-decision') check(ctx, d.scope === 'entity' && refKind === 'revision', ['sourceRef']);
        else check(ctx, d.disposition === 'blocking' && d.decisionScope === 'none', ['decisionScope']);
        break;
      case 'history-order':
        check(ctx, d.scope === 'entity' && refKind === 'page', ['sourceRef']);
        check(ctx, d.information === 'transformed', ['information']);
        check(ctx, kind === 'static', ['conversion']);
        check(ctx, d.disposition === 'blocking' && d.decisionScope === 'extraction-loss', ['disposition']);
        break;
      case 'history-access':
      case 'permission':
        check(ctx, d.disposition === 'requires-decision' || (d.disposition === 'blocking' && d.decisionScope === 'none'), ['disposition']);
        break;
    }
  });

const recordRaw = z.discriminatedUnion('kind', [personRaw, roleRaw, roleMembershipRaw, pageRaw, revisionRaw, policyRaw, attachmentRaw, linkRaw, diagnosticRaw]);

const checkpointRaw = z.strictObject({
  version: z.literal(1),
  adapter: adapterRaw,
  state: opaqueBounded(IMPORT_LIMITS.checkpointStateBytes),
});

/**
 * Entry guard of every public schema: depth, node count and JSON types are
 * settled before the strict schema walks the value, so a hostile input yields
 * one issue instead of one per element.
 */
function guarded<S extends z.ZodType>(schema: S, maxNodes: number = IMPORT_LIMITS.jsonNodes) {
  return z
    .unknown()
    .superRefine((value, ctx) => {
      try {
        assertJsonStructure(value, maxNodes);
      } catch (error) {
        const code = error instanceof ImportBundleError ? error.code : 'import.bundle.invalid_schema';
        fail(ctx, [], code, error instanceof ImportBundleError ? error.context.limit : undefined);
      }
    })
    .pipe(schema);
}

export const BundleSourceSchema = guarded(sourceRaw);
export const ImportCapabilitiesSchema = guarded(capabilitiesRaw);
export const StreamDescriptorSchema = guarded(streamDescriptorRaw);
export const BlobDescriptorSchema = guarded(blobDescriptorRaw);
export const BundleManifestSchema = guarded(manifestRaw, IMPORT_LIMITS.manifestJsonNodes);
export const BundleManifestInputSchema = guarded(manifestInputRaw, IMPORT_LIMITS.manifestJsonNodes);
export const BundleCompletionSchema = guarded(completionRaw, IMPORT_LIMITS.manifestJsonNodes);
export const PersonRecordSchema = guarded(personRaw);
export const RoleRecordSchema = guarded(roleRaw);
export const RoleMembershipRecordSchema = guarded(roleMembershipRaw);
export const PageRecordSchema = guarded(pageRaw);
export const RevisionRecordSchema = guarded(revisionRaw);
export const PolicyRecordSchema = guarded(policyRaw);
export const AttachmentRecordSchema = guarded(attachmentRaw);
export const LinkRecordSchema = guarded(linkRaw);
export const ImportDiagnosticSchema = guarded(diagnosticRaw);
export const ImportRecordSchema = guarded(recordRaw);
export const ImportPermissionBindingSchema = guarded(permissionBindingRaw);
export const ImportExpectedAccessSchema = guarded(expectedAccessRaw);
export const HistoricalRevisionAccessSchema = guarded(historicalAccessRaw);
export const HistoryOrderSchema = guarded(historyOrderRaw);
export const BodyLocationSchema = guarded(bodyLocationRaw);
export const LinkDestinationSchema = guarded(linkDestinationRaw);
export const LinkClassificationSchema = guarded(linkClassificationRaw);
export const ImportCheckpointSchema = guarded(checkpointRaw);

/** Internal: the checksummed envelope of `.preparing/checkpoint.json`. */
export const PreparationCheckpointSchema = guarded(
  z.strictObject({
    payload: z
      .strictObject({
        version: z.literal(1),
        input: manifestInputRaw,
        selectionDigest: DigestSchema,
        checkpoint: checkpointRaw,
        streams: streamList,
        blobs: blobList,
        acknowledgedCheckpoints: count.min(1),
      })
      .superRefine((payload, ctx) => {
        try {
          check(ctx, selectionDigestOf(payload.input.selection) === payload.selectionDigest, ['selectionDigest'], 'import.bundle.digest_mismatch');
        } catch {
          // An oversized selection is already reported on the field itself.
        }
      }),
    checksum: DigestSchema,
  }),
  IMPORT_LIMITS.manifestJsonNodes,
);

export type Coverage = z.infer<typeof coverage>;
export type HistoryCoverage = z.infer<typeof historyCoverage>;
export type HistoryAccess = z.infer<typeof historyAccess>;
export type SnapshotConsistency = z.infer<typeof snapshotConsistency>;
export type CheckpointSupport = z.infer<typeof checkpointSupport>;
export type ImportPermissionLevel = z.infer<typeof permissionLevel>;
export type DiagnosticId = string;
export type DateString = string;
export type Digest = string;

export type BundleSource = z.infer<typeof sourceRaw>;
export type ImportCapabilities = z.infer<typeof capabilitiesRaw>;
export type StreamDescriptor = z.infer<typeof streamDescriptorRaw>;
export type BlobDescriptor = z.infer<typeof blobDescriptorRaw>;
export type BundleManifest = z.infer<typeof manifestRaw>;
export type BundleManifestInput = z.infer<typeof manifestInputRaw>;
export type BundleCompletion = z.infer<typeof completionRaw>;
export type ExtractionDecision = z.infer<typeof extractionDecisionRaw>;
export type PersonRecord = z.infer<typeof personRaw>;
export type RoleRecord = z.infer<typeof roleRaw>;
export type RoleMembershipRecord = z.infer<typeof roleMembershipRaw>;
export type PageRecord = z.infer<typeof pageRaw>;
export type RevisionRecord = z.infer<typeof revisionRaw>;
export type PolicyRecord = z.infer<typeof policyRaw>;
export type AttachmentRecord = z.infer<typeof attachmentRaw>;
export type LinkRecord = z.infer<typeof linkRaw>;
export type ImportDiagnostic = z.infer<typeof diagnosticRaw>;
export type ImportRecord = z.infer<typeof recordRaw>;
export type ImportPermissionBinding = z.infer<typeof permissionBindingRaw>;
export type ImportExpectedAccess = z.infer<typeof expectedAccessRaw>;
export type HistoricalRevisionAccess = z.infer<typeof historicalAccessRaw>;
export type HistoryOrder = z.infer<typeof historyOrderRaw>;
export type BodyLocation = z.infer<typeof bodyLocationRaw>;
export type LinkDestination = z.infer<typeof linkDestinationRaw>;
export type LinkClassification = z.infer<typeof linkClassificationRaw>;
export type ImportCheckpoint = z.infer<typeof checkpointRaw>;

const RECORD_SCHEMAS: Record<(typeof STREAM_KINDS)[number], z.ZodType> = {
  person: PersonRecordSchema,
  role: RoleRecordSchema,
  roleMembership: RoleMembershipRecordSchema,
  page: PageRecordSchema,
  revision: RevisionRecordSchema,
  policy: PolicyRecordSchema,
  attachment: AttachmentRecordSchema,
  link: LinkRecordSchema,
  diagnostic: ImportDiagnosticSchema,
};

function contextFor(issue: z.core.$ZodIssue, limit: unknown): ImportBundleErrorContext {
  const context: ImportBundleErrorContext = {};
  // Every path segment here is a field name the schema itself declares.
  const field = issue.path.filter((part): part is string => typeof part === 'string').join('.');
  if (field) context.field = field;
  if (typeof limit === 'number') context.limit = limit;
  return context;
}

/**
 * Validates `value` against a schema and reports the first failure as a stable
 * error. The caller keeps using its own `value`: a schema never converts, so its
 * output is discarded.
 */
export function assertSchema<T>(schema: z.ZodType, value: unknown, context: ImportBundleErrorContext = {}): asserts value is T {
  const result = schema.safeParse(value);
  if (result.success) return;
  const issue = result.error.issues[0];
  const params = issue.code === 'custom' ? (issue.params as { code?: ImportBundleErrorCode; limit?: number } | undefined) : undefined;
  const code = params?.code ?? (issue.code === 'unrecognized_keys' ? 'import.bundle.unknown_field' : 'import.bundle.invalid_schema');
  throw new ImportBundleError(code, { ...context, ...contextFor(issue, params?.limit) });
}

export function assertRecord(kind: (typeof STREAM_KINDS)[number], value: unknown, context?: ImportBundleErrorContext): asserts value is ImportRecord {
  assertSchema(RECORD_SCHEMAS[kind], value, context);
}
