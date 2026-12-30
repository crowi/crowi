import { createHash } from 'node:crypto';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  BLOB,
  type BundleSpec,
  baseSpec,
  completePolicy,
  historyAccessNote,
  mutateSealedBundle,
  pageOf,
  readers,
  ref,
  revisionOf,
  type SealedChange,
  sealSpec,
} from './__fixtures__/build-bundles';
import { derivedRef, linksOf, note, policy } from './__fixtures__/sources/shared';
import { validateBundle, validateBundleCandidate } from './bundle-validator';
import { BundleWriter } from './bundle-writer';
import { ImportBundleError, isImportBundleErrorCode } from './errors';
import type { ImportDiagnostic, ImportRecord } from './schemas';
import { chunks, input, temporaryDirectories } from './test-fixtures';
import type { ValidationReport } from './validation-report';

const temporaryDirectory = temporaryDirectories();

const bundleDir = async () => join(await temporaryDirectory(), 'bundle');

async function reportOf(change: (spec: BundleSpec) => void = () => {}): Promise<ValidationReport> {
  const spec = baseSpec();
  change(spec);
  const dir = await bundleDir();
  await sealSpec(dir, spec);
  return validateBundle({ kind: 'sealed', dir });
}

/** For what only a change to the files can express: the writer refuses it. */
async function reportOfSealed(edit: SealedChange, change: (spec: BundleSpec) => void = () => {}): Promise<ValidationReport> {
  const spec = baseSpec();
  change(spec);
  const dir = await bundleDir();
  await sealSpec(dir, spec);
  await mutateSealedBundle(dir, edit);
  return validateBundle({ kind: 'sealed', dir });
}

const codesOf = (report: ValidationReport) => report.issues.map((issue) => issue.code.replace('import.validation.', '')).sort();

type Any = Record<string, any>;

const find = (spec: BundleSpec, kind: ImportRecord['kind'], key: string): Any => {
  const found = spec.records.find((record) => record.kind === kind && (record.kind === 'diagnostic' ? record.id : record.ref) === key);
  if (!found) throw new Error(`no ${kind} ${key}`);
  return found as Any;
};
const page = (spec: BundleSpec, id: string) => find(spec, 'page', ref('page', id));
const revision = (spec: BundleSpec, id: string) => find(spec, 'revision', ref('revision', id));
const policyOf = (spec: BundleSpec, subject: string) => spec.records.find((r) => r.kind === 'policy' && r.subject === subject) as Any;
const attachmentOf = (spec: BundleSpec) => find(spec, 'attachment', ref('attachment', 'f1'));
const drop = (spec: BundleSpec, predicate: (record: Any) => boolean) => {
  spec.records = spec.records.filter((record) => !predicate(record as Any));
};
const add = (spec: BundleSpec, ...records: ImportRecord[]) => spec.records.push(...records);
const copy = (value: Any) => structuredClone(value) as ImportRecord;

const p1 = ref('page', 'p1');
const p2 = ref('page', 'p2');
const alice = ref('person', 'alice');
const file = ref('attachment', 'f1');
const bob: ImportRecord = {
  kind: 'person',
  ref: ref('person', 'bob'),
  displayName: 'bob',
  email: 'bob@example.invalid',
  username: 'bob',
  missingAttributes: [],
};

const permissionLoss = (id: string, subject: `page/${string}` | `attachment/${string}`): ImportDiagnostic =>
  note(id, { subject: 'permission', scope: 'entity', information: 'missing', disposition: 'requires-decision', sourceRef: subject });

const selectionNote = (id: string, rest: Partial<ImportDiagnostic> = {}): ImportDiagnostic =>
  note(id, { subject: 'other', scope: 'selection', information: 'missing', disposition: 'requires-decision', ...rest });

const lossNote = (id: string, rest: Partial<ImportDiagnostic> = {}): ImportDiagnostic =>
  note(id, {
    subject: 'other',
    scope: 'entity',
    information: 'transformed',
    disposition: 'blocking',
    decisionScope: 'extraction-loss',
    sourceRef: file as ImportDiagnostic['sourceRef'],
    conversion: { kind: 'static', policy: 'renamed' },
    ...rest,
  });

const orderNote = (id: string, subject = p2): ImportDiagnostic =>
  note(id, {
    subject: 'history-order',
    scope: 'entity',
    information: 'transformed',
    disposition: 'blocking',
    decisionScope: 'extraction-loss',
    sourceRef: subject as ImportDiagnostic['sourceRef'],
    conversion: { kind: 'static', policy: 'ordered by date' },
  });

const excludeNote = (id: string): ImportDiagnostic => selectionNote(id, { disposition: 'blocking', severity: 'blocking', decisionScope: 'extraction-loss' });

const decide = (spec: BundleSpec, diagnostic: string, action: 'accept-conversion-loss' | 'exclude-from-selection' | 'accept-ordering-conversion') =>
  spec.completion.decisions.push({ diagnostic, action, reason: 'accepted' });

const convertedOrder = (spec: BundleSpec, diagnostic: string) => {
  page(spec, 'p2').historyOrder = { kind: 'accepted-conversion', evidence: ['dates'], diagnostic };
};

/** A link in p2's body, with its record and, when unresolved, its diagnostic. */
function addUnresolvedLink(spec: BundleSpec, withDiagnostic: (diagnostic: ImportDiagnostic) => ImportDiagnostic | null = (d) => d): void {
  const target = revision(spec, 'p2-0');
  target.body = '[x](/nowhere)';
  target.bodySha256 = createHash('sha256').update(target.body).digest('hex');
  const [{ link, diagnostic }] = linksOf(target as never, () => ({ type: 'source', candidates: [] }));
  spec.records.splice(spec.records.indexOf(target as never) + 1, 0, link);
  const kept = diagnostic && withDiagnostic(diagnostic);
  if (kept) add(spec, kept);
}

type Case = [name: string, change: (spec: BundleSpec) => void, expected: string[]];

const cases: Record<string, Case[]> = {
  'duplicates (V2-1)': [
    ['a person ref', (s) => add(s, copy(find(s, 'person', alice))), ['duplicate_ref']],
    ['a page ref', (s) => add(s, copy(page(s, 'p2'))), ['duplicate_ref']],
    ['an attachment ref', (s) => add(s, copy(attachmentOf(s))), ['duplicate_ref']],
    ['a revision ref', (s) => add(s, { ...revisionOf('p2', 1, false, 'again'), ref: ref('revision', 'p2-0') }), ['duplicate_ref']],
    ['a membership natural key', (s) => add(s, copy(s.records.find((r) => r.kind === 'roleMembership') as Any)), ['duplicate_natural_key']],
    ['a policy natural key', (s) => add(s, copy(policyOf(s, p2))), ['duplicate_natural_key']],
    [
      'one derived ref for two natural keys',
      (s) => {
        const first = s.records.find((r) => r.kind === 'roleMembership') as Any;
        add(s, bob, { ...first, person: ref('person', 'bob') } as ImportRecord);
      },
      ['duplicate_ref'],
    ],
    ['a diagnostic ID', (s) => add(s, copy(find(s, 'diagnostic', 'history-access:p2'))), ['duplicate_diagnostic_id']],
  ],
  'references (V2-2)': [
    ['a forward reference is allowed', (s) => add(s, ...s.records.splice(s.records.indexOf(page(s, 'p1') as never), 1)), []],
    ['a parent', (s) => (page(s, 'p2').parent = ref('page', 'nowhere')), ['unresolved_ref']],
    ['a creator', (s) => (page(s, 'p2').creator = ref('person', 'nobody')), ['unresolved_ref']],
    ['a revision author', (s) => (revision(s, 'p2-0').author = ref('person', 'nobody')), ['unresolved_ref']],
    ['a membership role', (s) => ((s.records.find((r) => r.kind === 'roleMembership') as Any).role = ref('role', 'none')), ['unresolved_ref']],
    ['a policy subject', (s) => add(s, completePolicy(ref('page', 'nowhere'))), ['unresolved_ref']],
    [
      'a binding principal',
      (s) => Object.assign(policyOf(s, p2), { mode: 'explicit', bindings: [{ principal: 'person', ref: ref('person', 'nobody'), level: 'read' }] }),
      ['unresolved_ref'],
    ],
    [
      'an expected principal',
      (s) => (policyOf(s, p2).expectedAccess.principals = [{ principal: 'role', ref: ref('role', 'none'), level: 'read' }]),
      ['unresolved_ref'],
    ],
    ['an attachment page', (s) => (attachmentOf(s).page = ref('page', 'nowhere')), ['unresolved_ref']],
    [
      'a diagnostic source',
      (s) => add(s, note('d', { subject: 'other', scope: 'entity', information: 'none', disposition: 'info', sourceRef: ref('page', 'nowhere') as never })),
      ['unresolved_ref'],
    ],
    [
      'a diagnostic about a missing link',
      (s) => add(s, note('d', { subject: 'other', scope: 'entity', information: 'none', disposition: 'info', sourceRef: ref('link', 'none') as never })),
      ['unresolved_ref'],
    ],
    [
      'a person as the source of `other`',
      (s) => add(s, note('d', { subject: 'other', scope: 'entity', information: 'none', disposition: 'info', sourceRef: alice as never })),
      ['wrong_ref_kind'],
    ],
    [
      'a page as the source of `link`',
      (s) => add(s, note('d', { subject: 'link', scope: 'entity', information: 'none', disposition: 'info', sourceRef: p1 as never })),
      ['wrong_ref_kind'],
    ],
    [
      'an existing link as a source',
      (s) => {
        const link = s.records.find((r) => r.kind === 'link') as Any;
        add(s, note('d', { subject: 'other', scope: 'entity', information: 'none', disposition: 'info', sourceRef: link.ref }));
      },
      ['wrong_ref_kind'],
    ],
  ],
  'parents (V2-3)': [
    ['a page that is its own parent', (s) => (page(s, 'p2').parent = p2), ['parent_cycle']],
    ['a two page cycle', (s) => (page(s, 'p1').parent = p2), ['parent_cycle']],
    ['a missing parent without diagnostic', (s) => Object.assign(page(s, 'p2'), { parent: null, parentMissing: true }), ['parent_missing_diagnostic']],
    [
      'a missing parent with its diagnostic',
      (s) => {
        Object.assign(page(s, 'p2'), { parent: null, parentMissing: true });
        add(s, note('d', { subject: 'other', scope: 'entity', information: 'missing', disposition: 'requires-decision', sourceRef: p2 as never }));
      },
      [],
    ],
  ],
  'pages and revisions (V2-4)': [
    [
      'no revision, current one is of another page',
      (s) => {
        drop(s, (r) => r.ref === ref('revision', 'p2-0'));
        page(s, 'p2').currentRevision = ref('revision', 'p1-1');
      },
      ['page_revision_missing'],
    ],
    ['no revision, current one is nowhere', (s) => drop(s, (r) => r.ref === ref('revision', 'p2-0')), ['unresolved_ref']],
    ['a current revision that is not current', (s) => (page(s, 'p1').currentRevision = ref('revision', 'p1-0')), ['current_revision_mismatch']],
    ['a history gap without diagnostic', (s) => (revision(s, 'p2-0').historyGap = ['none']), ['diagnostic_reference_missing']],
    ['a history gap naming another diagnostic', (s) => (revision(s, 'p2-0').historyGap = ['history-access:p2']), ['diagnostic_reference_mismatch']],
    [
      'a history gap with its diagnostic',
      (s) => {
        revision(s, 'p2-0').historyGap = ['gap'];
        add(
          s,
          note('gap', {
            subject: 'other',
            scope: 'entity',
            information: 'missing',
            disposition: 'requires-decision',
            sourceRef: ref('revision', 'p2-0') as never,
          }),
        );
      },
      [],
    ],
  ],
  'history access (V2-5)': [
    [
      'two revisions under current-only',
      (s) => (s.completion.capabilities.pages.history = 'current-only'),
      ['history_access_claim_invalid', 'history_capability_mismatch'],
    ],
    [
      'two revisions under unavailable, claiming nothing',
      (s) => {
        s.completion.capabilities.pages.history = 'unavailable';
        page(s, 'p1').historyAccess = 'unknown';
        add(s, historyAccessNote('p1'));
      },
      ['history_capability_mismatch'],
    ],
    [
      'a claim over a history gap',
      (s) => {
        revision(s, 'p1-0').historyGap = ['gap'];
        add(
          s,
          note('gap', {
            subject: 'other',
            scope: 'entity',
            information: 'missing',
            disposition: 'requires-decision',
            sourceRef: ref('revision', 'p1-0') as never,
          }),
        );
      },
      ['history_access_claim_invalid'],
    ],
    [
      'an unknown base level',
      (s) => (revision(s, 'p1-0').historicalAccess = { coverage: 'partial', expectedAccess: { ...readers(), everyone: null }, evidence: [] }),
      ['history_access_claim_invalid'],
    ],
    [
      'a principal known on one side only',
      (s) => {
        add(s, bob);
        revision(s, 'p1-0').historicalAccess.expectedAccess.principals.push({ principal: 'person', ref: ref('person', 'bob'), level: 'read' });
      },
      ['history_access_claim_invalid'],
    ],
    [
      'a person only the page policy binds',
      (s) => {
        add(s, bob);
        Object.assign(policyOf(s, p1), { mode: 'explicit', bindings: [{ principal: 'person', ref: ref('person', 'bob'), level: 'read' }] });
      },
      ['history_access_claim_invalid'],
    ],
    ['same-as-page over different viewers', (s) => (revision(s, 'p1-0').historicalAccess.expectedAccess.everyone = 'none'), ['history_access_claim_invalid']],
    ['narrower without anyone losing access', (s) => (page(s, 'p1').historyAccess = 'narrower'), ['history_access_claim_invalid']],
    [
      'narrower with its diagnostic',
      (s) => {
        page(s, 'p1').historyAccess = 'narrower';
        revision(s, 'p1-0').historicalAccess.expectedAccess.everyone = 'none';
        add(s, historyAccessNote('p1'));
      },
      [],
    ],
    [
      'narrower without its diagnostic',
      (s) => {
        page(s, 'p1').historyAccess = 'narrower';
        revision(s, 'p1-0').historicalAccess.expectedAccess.everyone = 'none';
      },
      ['history_access_diagnostic_missing'],
    ],
    ['unknown without its diagnostic', (s) => drop(s, (r) => r.id === 'history-access:p2'), ['history_access_diagnostic_missing']],
  ],
  'history order (V2-6)': [
    [
      'a converted order with its decision',
      (s) => {
        convertedOrder(s, 'order');
        add(s, orderNote('order'));
        decide(s, 'order', 'accept-ordering-conversion');
      },
      [],
    ],
    ['a converted order without diagnostic', (s) => convertedOrder(s, 'none'), ['diagnostic_reference_missing']],
    ['a converted order naming another diagnostic', (s) => convertedOrder(s, 'history-access:p2'), ['diagnostic_reference_mismatch']],
    [
      'a converted order without decision',
      (s) => {
        convertedOrder(s, 'order');
        add(s, orderNote('order'));
      },
      ['history_order_decision_missing'],
    ],
    [
      'a converted order with another action',
      (s) => {
        convertedOrder(s, 'order');
        add(s, orderNote('order'));
        decide(s, 'order', 'accept-conversion-loss');
      },
      ['decision_target_invalid', 'history_order_decision_missing'],
    ],
    [
      'an ordering decision on a source-ordered page',
      (s) => {
        add(s, orderNote('order'));
        decide(s, 'order', 'accept-ordering-conversion');
      },
      ['blocking_not_releasable', 'decision_target_invalid'],
    ],
  ],
  'policies and attachments (V2-7)': [
    ['a page without policy', (s) => drop(s, (r) => r.kind === 'policy' && r.subject === p2), ['policy_missing']],
    ['an attachment without policy', (s) => drop(s, (r) => r.kind === 'policy' && r.subject === file), ['policy_missing']],
    ['another coverage than the policy', (s) => (attachmentOf(s).accessCoverage = 'partial'), ['attachment_access_mismatch']],
    ['other evidence than the policy', (s) => (attachmentOf(s).accessEvidence = ['other']), ['attachment_access_mismatch']],
    ['a file nothing uses', (s) => s.blobs.push('unused'), ['unreferenced_blob']],
    [
      'two attachments of one file',
      (s) => add(s, { ...(attachmentOf(s) as ImportRecord & { kind: 'attachment' }), ref: ref('attachment', 'f2') }, completePolicy(ref('attachment', 'f2'))),
      [],
    ],
  ],
  'coverage (V2-8)': [
    [
      'complete over a partial page policy',
      (s) => {
        Object.assign(policyOf(s, p2), { coverage: 'partial', losses: ['loss'] });
        add(s, permissionLoss('loss', p2));
      },
      ['coverage_contradiction', 'coverage_contradiction'],
    ],
    ['complete with a page permission diagnostic', (s) => add(s, permissionLoss('loss', p2)), ['coverage_contradiction']],
    [
      'complete with a selection permission diagnostic',
      (s) => add(s, selectionNote('loss', { subject: 'permission' })),
      ['coverage_contradiction', 'coverage_contradiction'],
    ],
    [
      // Both rules are about one capability, so only the first is reported.
      'absent with complete policies and no loss',
      (s) => (s.completion.capabilities.pages.permissions = 'absent'),
      ['coverage_contradiction'],
    ],
    ['partial without a loss diagnostic', (s) => (s.completion.capabilities.pages.permissions = 'partial'), ['coverage_loss_missing']],
    [
      'complete pages with absent attachments',
      (s) => {
        s.completion.capabilities.attachments.permissions = 'absent';
        Object.assign(policyOf(s, file), { coverage: 'absent', mode: 'explicit', evidence: [], expectedAccess: null, losses: ['loss'] });
        Object.assign(attachmentOf(s), { accessCoverage: 'absent', accessEvidence: [] });
        add(s, permissionLoss('loss', file));
      },
      [],
    ],
    [
      'partial pages with complete attachments',
      (s) => {
        s.completion.capabilities.pages.permissions = 'partial';
        Object.assign(policyOf(s, p2), { coverage: 'partial', losses: ['loss'] });
        add(s, permissionLoss('loss', p2));
      },
      [],
    ],
    [
      'a partial policy naming no loss',
      (s) => {
        s.completion.capabilities.pages.permissions = 'partial';
        policyOf(s, p2).coverage = 'partial';
        add(s, permissionLoss('loss', p2));
      },
      ['coverage_loss_missing'],
    ],
    [
      'a loss that does not exist',
      (s) => {
        s.completion.capabilities.pages.permissions = 'partial';
        Object.assign(policyOf(s, p2), { coverage: 'partial', losses: ['none'] });
        add(s, permissionLoss('loss', p2));
      },
      ['diagnostic_reference_missing'],
    ],
    [
      'a loss about another page',
      (s) => {
        s.completion.capabilities.pages.permissions = 'partial';
        Object.assign(policyOf(s, p2), { coverage: 'partial', losses: ['loss'] });
        add(s, permissionLoss('loss', p1));
      },
      ['diagnostic_reference_mismatch'],
    ],
    [
      'available history with a selection-wide history loss',
      (s) => add(s, selectionNote('loss', { subject: 'history-access' })),
      ['coverage_contradiction', 'diagnostic_target_invalid'],
    ],
  ],
  'diagnostics and gaps (V2-9)': [
    [
      'a selection-wide link diagnostic',
      (s) => add(s, note('d', { subject: 'link', scope: 'selection', information: 'none', disposition: 'info' })),
      ['diagnostic_target_invalid'],
    ],
    [
      'a selection-wide body diagnostic',
      (s) => add(s, note('d', { subject: 'body-conversion', scope: 'selection', information: 'none', disposition: 'info' })),
      ['diagnostic_target_invalid'],
    ],
    ['a page without creator', (s) => (page(s, 'p2').creator = null), ['missing_record_diagnostic']],
    ['a revision without author', (s) => (revision(s, 'p2-0').author = null), ['missing_record_diagnostic']],
    ['an attachment without author', (s) => (attachmentOf(s).author = null), ['missing_record_diagnostic']],
    [
      'a missing author with its diagnostic',
      (s) => {
        attachmentOf(s).author = null;
        add(s, note('d', { subject: 'other', scope: 'entity', information: 'missing', disposition: 'requires-decision', sourceRef: file as never }));
      },
      [],
    ],
    ['an inexact snapshot without gap', (s) => (s.completion.capabilities.consistency.snapshot = 'best-effort'), ['snapshot_diagnostic_missing']],
    [
      'an inexact snapshot with its gap',
      (s) => {
        s.completion.capabilities.consistency.snapshot = 'best-effort';
        s.completion.gaps = ['gap'];
        add(s, selectionNote('gap'));
      },
      [],
    ],
    ['a gap that does not exist', (s) => (s.completion.gaps = ['none']), ['diagnostic_reference_missing']],
    [
      'a gap that says nothing is lost',
      (s) => {
        s.completion.gaps = ['gap'];
        add(s, selectionNote('gap', { information: 'none', disposition: 'info', severity: 'info', decisionScope: 'none' }));
      },
      ['diagnostic_reference_mismatch'],
    ],
    [
      'a gap for a failed read',
      (s) => {
        s.completion.gaps = ['gap'];
        add(s, selectionNote('gap', { disposition: 'blocking', severity: 'blocking', decisionScope: 'none' }));
      },
      ['blocking_not_releasable', 'diagnostic_reference_mismatch'],
    ],
  ],
  'decisions (V2-10)': [
    [
      'the three decisions that release a diagnostic',
      (s) => {
        add(s, lossNote('loss'), excludeNote('excluded'), orderNote('order'));
        convertedOrder(s, 'order');
        decide(s, 'loss', 'accept-conversion-loss');
        decide(s, 'excluded', 'exclude-from-selection');
        decide(s, 'order', 'accept-ordering-conversion');
        s.completion.gaps = ['excluded'];
      },
      [],
    ],
    ['a decision about no diagnostic', (s) => decide(s, 'none', 'accept-conversion-loss'), ['diagnostic_reference_missing']],
    ['a decision about a target-plan diagnostic', (s) => decide(s, 'history-access:p2', 'accept-conversion-loss'), ['decision_target_invalid']],
    [
      'a body loss accepted at extraction',
      (s) => {
        add(
          s,
          note('body', {
            subject: 'body-conversion',
            scope: 'entity',
            information: 'transformed',
            disposition: 'requires-decision',
            sourceRef: ref('revision', 'p2-0') as never,
            sourceLocation: 'x',
            conversion: { kind: 'static', policy: 'x' },
          }),
        );
        decide(s, 'body', 'accept-conversion-loss');
      },
      ['decision_target_invalid'],
    ],
    [
      'an ordering decision on a converted page about another diagnostic',
      (s) => {
        add(s, orderNote('order'), orderNote('second'));
        convertedOrder(s, 'order');
        decide(s, 'order', 'accept-ordering-conversion');
        decide(s, 'second', 'accept-ordering-conversion');
      },
      ['blocking_not_releasable', 'decision_target_invalid'],
    ],
    [
      'exclusion of an entity loss',
      (s) => {
        add(s, lossNote('loss'));
        decide(s, 'loss', 'exclude-from-selection');
      },
      ['decision_target_invalid'],
    ],
    [
      'acceptance of a selection loss',
      (s) => {
        add(s, excludeNote('excluded'));
        decide(s, 'excluded', 'accept-conversion-loss');
      },
      ['decision_target_invalid'],
    ],
    ['a conversion loss without decision', (s) => add(s, lossNote('loss')), ['blocking_decision_missing']],
    ['an exclusion without decision', (s) => add(s, excludeNote('excluded')), ['blocking_decision_missing']],
    [
      'a loss with no conversion',
      (s) => {
        const { conversion: _conversion, ...bare } = lossNote('loss');
        add(s, bare);
        decide(s, 'loss', 'accept-conversion-loss');
      },
      ['blocking_not_releasable', 'decision_target_invalid'],
    ],
    [
      'an unknown code is kept and still blocks',
      (s) => add(s, lossNote('loss', { code: 'import.future.unheard', decisionScope: 'none' })),
      ['blocking_not_releasable'],
    ],
  ],
  'links (V2-11)': [
    [
      'a destination without record in a revision that has none',
      (s) => Object.assign(revision(s, 'p2-0'), revisionOf('p2', 0, true, '[x](https://example.invalid/)')),
      ['import.link.missing_destination'],
    ],
    ['an unresolved link with its diagnostic', (s) => addUnresolvedLink(s), []],
    ['an unresolved link without diagnostic', (s) => addUnresolvedLink(s, () => null), ['diagnostic_reference_missing']],
    [
      'an unresolved link whose diagnostic is elsewhere',
      (s) => addUnresolvedLink(s, (d) => ({ ...d, location: { start: 1, end: 2, unit: 'utf16' } })),
      ['link_diagnostic_mismatch'],
    ],
    [
      'a source link to nothing',
      (s) => ((s.records.find((r) => r.kind === 'link' && r.classification.type === 'source') as Any).classification.ref = ref('page', 'nowhere')),
      ['unresolved_ref'],
    ],
    [
      'a classification that contradicts its destination',
      (s) => ((s.records.find((r) => r.kind === 'link' && r.classification.type === 'external') as Any).classification.url = 'https://other.invalid/'),
      ['import.link.invalid_classification'],
    ],
  ],
};

const exercised = new Set<string>(['attachment_blob_mismatch']);

describe('whole-bundle validation', () => {
  test('the bundle the cases start from is valid', async () => {
    const report = await reportOf();
    expect(report.issues).toEqual([]);
    expect(report).toMatchObject({
      phase: 'whole',
      status: 'valid',
      issueCount: 0,
      blobCount: 1,
      counts: { page: 2, revision: 3, link: 2 },
      capabilities: { pages: { permissions: 'complete', history: 'available' }, checkpoint: 'none' },
    });
  });

  describe.each(Object.entries(cases))('%s', (_section, rows) => {
    test.each(rows)('%s', async (_name, change, expected) => {
      const report = await reportOf(change);
      expect(codesOf(report)).toEqual([...expected].sort());
      expect(report.status).toBe(expected.length === 0 ? 'valid' : 'invalid');
      for (const issue of report.issues) expect(issue.message).toBe(new ImportBundleError(issue.code).message);
      for (const code of expected) exercised.add(code);
    });
  });

  test('a size or digest that is not the file’s', async () => {
    const resized = await reportOfSealed({ records: { attachment: (records) => records.map((r) => ({ ...r, size: Buffer.byteLength(BLOB) + 1 })) } });
    expect(codesOf(resized)).toEqual(['attachment_blob_mismatch']);
    const renamed = await reportOfSealed({ records: { attachment: (records) => records.map((r) => ({ ...r, sha256: '0'.repeat(64) })) } });
    expect(codesOf(renamed)).toEqual(['attachment_blob_mismatch', 'unreferenced_blob']);
  });

  test('every validation code has a case', () => {
    const messages = [...exercised].filter((code) => !code.startsWith('import.')).map((code) => `import.validation.${code}`);
    expect(messages.every(isImportBundleErrorCode)).toBe(true);
    expect(new Set(messages).size).toBe(28);
  });
});

describe('what the schema and file checks refuse keeps their code', () => {
  const editOne = (kind: 'page' | 'revision' | 'policy', predicate: (r: Any) => boolean, change: Any): SealedChange => ({
    records: { [kind]: (records: Any[]) => records.map((record) => (predicate(record) ? { ...record, ...change } : record)) },
  });
  const isP2 = (r: Any) => r.ref === p2;
  const physical: [string, SealedChange, string][] = [
    ['a typed ref of the wrong kind', editOne('page', isP2, { parent: alice }), 'import.ref.invalid'],
    ['a missing parent that names one', editOne('page', isP2, { parentMissing: true }), 'import.bundle.invalid_schema'],
    ['empty order evidence', editOne('page', isP2, { historyOrder: { kind: 'source-evidence', evidence: [] } }), 'import.bundle.invalid_schema'],
    [
      'complete historical access without evidence',
      editOne('revision', (r) => r.current === false, { historicalAccess: { coverage: 'complete', expectedAccess: readers(), evidence: [] } }),
      'import.bundle.invalid_schema',
    ],
    ['complete policy without evidence', editOne('policy', (r) => r.subject === p2, { evidence: [] }), 'import.bundle.invalid_schema'],
    [
      'complete policy without a base level',
      editOne('policy', (r) => r.subject === p2, { expectedAccess: { ...readers(), anonymous: null } }),
      'import.bundle.invalid_schema',
    ],
    ['two current revisions', editOne('revision', (r) => r.current === false, { current: true, historicalAccess: null }), 'import.revision.order'],
    [
      'no current revision',
      editOne('revision', (r) => r.ref === ref('revision', 'p2-0'), {
        current: false,
        historicalAccess: { coverage: 'partial', expectedAccess: null, evidence: [] },
      }),
      'import.revision.order',
    ],
    ['two links at one place', { records: { link: (records: Any[]) => [records[0], ...records] } }, 'import.link.order'],
  ];

  test.each(physical)('%s', async (_name, edit, code) => {
    const report = await reportOfSealed(edit);
    expect(report).toMatchObject({ phase: 'physical', status: 'invalid', issueCount: 1, capabilities: null, counts: null, blobCount: null });
    expect(report.issues.map((issue) => issue.code)).toEqual([code]);
    expect(report.bundleDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  test('an entity omission that points at no page', async () => {
    const report = await reportOfSealed(
      { records: { diagnostic: (records: Any[]) => records.map((r) => ({ ...r, sourceRef: ref('revision', 'p2-0') })) } },
      (s) =>
        add(
          s,
          note('omitted', {
            subject: 'omitted-page-data',
            scope: 'entity',
            information: 'missing',
            disposition: 'requires-decision',
            sourceRef: p2 as never,
            omittedDataKind: 'comments',
            conversion: { kind: 'unsupported', policy: 'left out' },
          }),
        ),
    );
    expect(report.issues.map((issue) => issue.code)).toEqual(['import.bundle.invalid_schema']);
  });

  test.each([
    ['two decisions for one diagnostic', ['accepted', 'accepted']],
    ['a blank reason', ['  ']],
  ])('%s is a manifest defect', async (_name, reasons) => {
    const report = await reportOfSealed({
      manifest: (manifest) => (manifest.extraction.decisions = reasons.map((reason) => ({ diagnostic: 'd', action: 'accept-conversion-loss', reason }))),
    });
    expect(report).toMatchObject({ phase: 'manifest', bundleDigest: null, capabilities: null, counts: null, blobCount: null });
    expect(report.issues.map((issue) => issue.code)).toEqual(['import.bundle.invalid_schema']);
  });
});

describe('sealed and candidate', () => {
  test('a candidate with a defect is rejected with its first issue and stays unsealed', async () => {
    const spec = baseSpec();
    drop(spec, (r) => r.kind === 'policy' && r.subject === p2);
    const dir = await bundleDir();
    const writer = await BundleWriter.open(dir, input({ checkpointSupport: 'none' }));
    for (const blob of spec.blobs) await writer.blob(chunks(blob));
    for (const record of spec.records) await writer.record(record);
    await expect(writer.seal(spec.completion, validateBundleCandidate)).rejects.toMatchObject({
      code: 'import.validation.policy_missing',
      context: { ref: p2, field: 'subject' },
    });
    await writer.abort();
    expect(await readdir(dir)).not.toContain('manifest.json');
    expect(await readdir(dir)).not.toContain('manifest.tmp');
  });

  test('a candidate with warnings and pending decisions resolves, and reads the same once sealed', async () => {
    const spec = baseSpec();
    const dir = await bundleDir();
    const writer = await BundleWriter.open(dir, input({ checkpointSupport: 'none' }));
    for (const blob of spec.blobs) await writer.blob(chunks(blob));
    for (const record of spec.records) await writer.record(record);
    let candidateReport: ValidationReport | undefined;
    const sealed = await writer.seal(spec.completion, async (candidate) => {
      await expect(validateBundleCandidate(candidate)).resolves.toBeUndefined();
      candidateReport = await validateBundle({ kind: 'candidate', ...candidate });
    });
    const report = await validateBundle({ kind: 'sealed', dir });
    expect(report).toEqual(candidateReport);
    expect(report).toMatchObject({ phase: 'whole', bundleDigest: sealed.bundleDigest, requiredDecisionCount: 1 });
  });

  test('without a manifest, and with damaged files', async () => {
    const dir = await bundleDir();
    const absent = await validateBundle({ kind: 'sealed', dir });
    expect(absent).toMatchObject({ phase: 'manifest', status: 'invalid', bundleDigest: null, diagnosticCountsComplete: false });
    expect(absent.issues.map((issue) => issue.code)).toEqual(['import.bundle.unsealed']);

    const sealed = await sealSpec(dir, baseSpec());
    await writeFile(join(dir, 'records', 'role.ndjson'), '');
    const damaged = await validateBundle({ kind: 'sealed', dir });
    expect(damaged).toMatchObject({ phase: 'physical', bundleDigest: sealed.bundleDigest, diagnosticCountsByCode: [], warnings: [], losses: [] });
    await expect(validateBundleCandidate({ dir, ...sealed })).rejects.toBeInstanceOf(ImportBundleError);
  });
});

describe('the report carries identifiers, not content', () => {
  const secret = (name: string) => `SENTINEL-${name}`;

  test('no free text reaches the report, an error or the console', async () => {
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => jest.spyOn(console, level));
    const address = `https://example.invalid/${secret('url')}?token=${secret('token')}&cookie=${secret('cookie')}`;
    const spec = baseSpec();
    const change = (s: BundleSpec) => {
      const linked = revision(s, 'p2-0');
      linked.body = `${secret('body')} [${secret('text')}](${address})`;
      linked.bodySha256 = createHash('sha256').update(linked.body).digest('hex');
      const [{ link }] = linksOf(linked as never, () => ({ type: 'external' }));
      s.records.splice(s.records.indexOf(linked as never) + 1, 0, link);
      attachmentOf(s).filename = secret('filename');
      s.completion.capabilities.consistency.basis = [secret('basis')];
      s.completion.capabilities.attachments.evidence = [secret('evidence')];
      s.completion.capabilities.consistency.snapshot = 'cursor-consistent';
      (s.records[0] as Any).email = `${secret('email')}@example.invalid`;
      add(
        s,
        selectionNote('omitted', {
          subject: 'omitted-page-data',
          omittedDataKind: secret('omitted kind'),
          message: secret('message'),
          sourceLocation: secret('location'),
          conversion: { kind: 'lost', policy: secret('policy') },
        }),
      );
      add(s, excludeNote('excluded'));
      s.completion.decisions.push({ diagnostic: 'excluded', action: 'exclude-from-selection', reason: secret('reason') });
      page(s, 'p2').parent = ref('page', 'nowhere');
    };
    change(spec);
    // The fixture really holds what must not come out.
    expect(spec.records.find((r) => r.kind === 'link' && r.revision === ref('revision', 'p2-0'))).toMatchObject({
      expectedText: expect.stringContaining(secret('url')),
      destination: { raw: expect.stringContaining(secret('url')) },
    });

    const dir = await bundleDir();
    const writer = await BundleWriter.open(dir, input({ checkpointSupport: 'none', selection: { query: secret('selection') } }));
    for (const blob of spec.blobs) await writer.blob(chunks(blob));
    for (const record of spec.records) await writer.record(record);
    let report!: ValidationReport;
    const rejected = await writer
      .seal(spec.completion, async (candidate) => {
        report = await validateBundle({ kind: 'candidate', ...candidate });
        await validateBundleCandidate(candidate);
      })
      .then(
        () => null,
        (error: ImportBundleError) => error,
      );
    await writer.abort();

    expect(report.status).toBe('invalid');
    expect(JSON.stringify(report)).not.toContain('SENTINEL');
    expect(report.requiredDecisions.find((d) => d.id === 'omitted')).toMatchObject({
      omittedDataKind: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      sourceLocationDigest: createHash('sha256').update(secret('location')).digest('hex'),
      conversionPolicyDigest: createHash('sha256').update(secret('policy')).digest('hex'),
    });
    expect(report.capabilities).toEqual({
      pages: { permissions: 'complete', history: 'available' },
      attachments: { permissions: 'complete' },
      consistency: { snapshot: 'cursor-consistent' },
      checkpoint: 'none',
    });
    const allowed = ['stream', 'line', 'ref', 'diagnosticId', 'sha256', 'field', 'limit', 'offset'];
    for (const issue of report.issues) expect(allowed).toEqual(expect.arrayContaining(Object.keys(issue.context)));
    expect(rejected).toBeInstanceOf(ImportBundleError);
    expect(rejected?.code).toBe(report.issues[0].code);
    expect(`${rejected?.message} ${JSON.stringify(rejected?.context)}`).not.toContain('SENTINEL');
    for (const spy of consoleSpies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  test('a safe type label is shown as it is', async () => {
    const report = await reportOf((s) =>
      add(
        s,
        selectionNote('omitted', { subject: 'omitted-page-data', omittedDataKind: 'comments', sourceLocation: 'x', conversion: { kind: 'lost', policy: 'x' } }),
      ),
    );
    expect(report.requiredDecisions.find((d) => d.id === 'omitted')?.omittedDataKind).toBe('comments');
  });

  test('an unexpected failure loses its message', async () => {
    const dir = await bundleDir();
    await sealSpec(dir, baseSpec());
    const broken = jest.spyOn(Map.prototype, 'values').mockImplementation(() => {
      throw new Error(secret('exception'));
    });
    const failure = await validateBundle({ kind: 'sealed', dir }).then(
      () => null,
      (error: Error) => error,
    );
    broken.mockRestore();
    expect(failure).toMatchObject({ code: 'import.bundle.incomplete' });
    expect(failure?.message).not.toContain('SENTINEL');
  });
});

describe('the decisions a new extraction needs', () => {
  const rows = (report: ValidationReport) => report.extractionRequirements.map((row) => [row.diagnosticId, row.allowedActions]);

  test('one row per releasable diagnostic without a decision, with the one action that releases it', async () => {
    const report = await reportOf((spec) => {
      add(spec, lossNote('conversion'), excludeNote('excluded'), orderNote('order'));
      convertedOrder(spec, 'order');
    });
    expect(Object.fromEntries(rows(report))).toEqual({
      conversion: ['accept-conversion-loss'],
      excluded: ['exclude-from-selection'],
      order: ['accept-ordering-conversion'],
    });
    expect(report.extractionRequirementsTruncated).toBe(false);
  });

  test('a decided diagnostic and one nothing releases have no row', async () => {
    const report = await reportOf((spec) => {
      add(spec, excludeNote('decided'), selectionNote('hopeless', { disposition: 'blocking', severity: 'blocking', decisionScope: 'none' }));
      decide(spec, 'decided', 'exclude-from-selection');
    });
    expect(rows(report)).toEqual([]);
  });

  test('the list is cut at its limit', async () => {
    const report = await reportOf((spec) => add(spec, ...Array.from({ length: 201 }, (_, i) => excludeNote(`excluded-${String(i).padStart(3, '0')}`))));
    expect(report.extractionRequirements).toHaveLength(200);
    expect(report.extractionRequirementsTruncated).toBe(true);
  });

  test('the diagnostics read before the issue list filled up still have rows', async () => {
    const report = await reportOf((spec) => {
      add(spec, excludeNote('excluded'));
      add(spec, ...Array.from({ length: 201 }, (_, i) => permissionLoss(`missing-${String(i).padStart(3, '0')}`, `page/nowhere-${i}`)));
    });
    expect(report.issuesTruncated).toBe(true);
    expect(rows(report)).toEqual([['excluded', ['exclude-from-selection']]]);
  });

  test('a failure of the files leaves no row', async () => {
    const report = await reportOfSealed({ records: { page: (records) => records.map((record) => ({ ...record, colour: 'red' })) } }, (spec) => {
      add(spec, excludeNote('excluded'));
      decide(spec, 'excluded', 'exclude-from-selection');
    });
    expect(report.phase).toBe('physical');
    expect(rows(report)).toEqual([]);
  });
});
