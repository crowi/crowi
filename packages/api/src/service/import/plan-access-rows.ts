/**
 * The access change rows of one decided page: which of the page, its attachments and past revisions differ from what
 * the source gave, or were decided on, and why.
 */
import type { BundleRef, DiagnosticId, ImportExpectedAccess } from '@crowi/import-contract';
import { compareLevel } from 'src/models/page-permission-level';
import type { PageAccessComputation } from './access-computation';
import type { Level } from './access-types';
import type { PageSource } from './plan-access-input';
import { type AccessReason, type ActivationIncrease, REASON_ORDER } from './plan-access-types';
import { compareUtf8 } from './plan-allocation';
import type { AccessAfter, AccessChange, HistorySelection, TargetId } from './plan-types';

export type ResolvedComputation = Extract<PageAccessComputation, { kind: 'resolved' }>;

export type RowDraft = Readonly<{
  subject: AccessChange['subject'];
  page: BundleRef<'page'>;
  action: AccessChange['action'];
  diagnosticIds: readonly DiagnosticId[];
  before: ImportExpectedAccess | null;
  reasons: readonly AccessReason[];
  activationIncreases?: readonly ActivationIncrease[];
}>;

export type PageDiagnosticIds = Readonly<{
  /** The permission diagnostics of the page. */
  permission: readonly DiagnosticId[];
  history: readonly DiagnosticId[];
  attachments: ReadonlyMap<BundleRef<'attachment'>, readonly DiagnosticId[]>;
}>;

type Interval = ResolvedComputation['expected']['sources'][number]['values'][number];

export const readable = (level: Level | null): boolean => level !== null && compareLevel(level, 'read') >= 0;
const hidden = (level: Level | null): boolean => level !== null && level !== 'none';

/** Whether a source value differs from the level planned for some subject, unknown counting as different. */
function differs(values: readonly Interval[], levels: readonly Level[], expected: ImportExpectedAccess | null): boolean {
  if (expected === null || expected.anonymous !== 'none' || expected.linkClaimant !== 'none') return true;
  return levels.some((level, i) => values[i].lo !== level || values[i].hi !== level);
}

type PlannedValues = NonNullable<ResolvedComputation['expected']['values']>;

/**
 * Levels the source gave beyond the planned ones, and levels planned beyond them, leaving the stewards aside.
 * `beforeNarrowing` is the page before a narrowing decision: a loss it already had is not that decision's.
 */
function movement(
  values: readonly Interval[],
  levels: readonly Level[],
  stewards: readonly boolean[],
  expected: ImportExpectedAccess | null,
  beforeNarrowing: PlannedValues | null,
) {
  let descriptorLowered = false;
  let lostRegardless = false;
  let raised = false;
  let stewardRaised = false;
  levels.forEach((level, i) => {
    const { lo, hi } = values[i];
    if (stewards[i]) {
      if (compareLevel(lo ?? 'none', level) < 0) stewardRaised = true;
      return;
    }
    if (hi !== null && compareLevel(hi, level) > 0) {
      descriptorLowered = true;
      if (beforeNarrowing === null || compareLevel(hi, beforeNarrowing[i].hi) > 0) lostRegardless = true;
    }
    if (lo === null || compareLevel(lo, level) < 0) raised = true;
  });
  // Nobody on the target reads anonymously or by a share link, so no narrowing decision accounts for losing that.
  const publicLowered = expected !== null && (hidden(expected.anonymous) || hidden(expected.linkClaimant));
  const readerRaised = levels.some((level, i) => !stewards[i] && readable(values[i].lo) && compareLevel(level, values[i].lo as Level) > 0);
  return { lowered: descriptorLowered || publicLowered, sourceWider: lostRegardless || publicLowered, raised, readerRaised, stewardRaised };
}

/** Whether a record's set of readers was adopted as the recorded signed-in one, which a complete record is not. */
export function isRecordedSet(access: PageSource['access'], values: readonly Interval[], eligible: boolean): boolean {
  return access.coverage === 'partial' && eligible && access.expectedAccess !== null && values.every((value) => value.lo !== null && value.hi !== null);
}

const isUnknownSet = (access: PageSource['access'], values: readonly Interval[], eligible: boolean): boolean => {
  const { expectedAccess: expected } = access;
  const known = values.every((value) => value.lo !== null && value.hi !== null);
  const complete = access.coverage === 'complete' && expected !== null && expected.anonymous !== null && expected.linkClaimant !== null;
  return !known || (!complete && !isRecordedSet(access, values, eligible));
};

export type RowInput = Readonly<{
  source: PageSource;
  computation: ResolvedComputation;
  selection: HistorySelection;
  diagnosticIds: PageDiagnosticIds;
  /** The role principals of the page's value whose Role the source is mapped onto. */
  mappedRoleLevels: readonly Level[];
  everyone: Level;
  recordedEligible: boolean;
  /** The page's values without its narrowing decisions, asked only of a page that has one. */
  beforeNarrowing: () => PlannedValues;
}>;

type Flags = {
  unknownReaders: boolean;
  recorded: boolean;
  publicPages: boolean;
  likeFiles: ReadonlySet<string>;
  narrowFiles: ReadonlySet<string> | null;
  likeHistory: boolean;
  narrowHistory: boolean;
  cannotNarrow: boolean;
  allowed: boolean;
};

function flagsOf(computation: ResolvedComputation): Flags {
  const flags: Flags = {
    unknownReaders: false,
    recorded: false,
    publicPages: false,
    likeFiles: new Set(),
    narrowFiles: null,
    likeHistory: false,
    narrowHistory: false,
    cannotNarrow: false,
    allowed: false,
  };
  for (const { kind, choice, subjects } of computation.applied) {
    if (kind === 'unknownPages') {
      if (choice === 'use-recorded-access') flags.recorded = true;
      else flags.unknownReaders = true;
    } else if (kind === 'publicPages') flags.publicPages = true;
    else if (kind === 'differentFiles') {
      if (choice === 'like-page') flags.likeFiles = new Set(subjects);
      else flags.narrowFiles = new Set(subjects);
    } else if (kind === 'differentHistory') {
      flags.likeHistory = choice === 'like-page';
      flags.narrowHistory = choice === 'narrow-page';
    } else if (choice === 'narrow-page') flags.cannotNarrow = true;
    else flags.allowed = true;
  }
  return flags;
}

const ordered = (reasons: ReadonlySet<AccessReason>): AccessReason[] => REASON_ORDER.filter((reason) => reasons.has(reason));

export function pageRows(input: RowInput): RowDraft[] {
  const { source, computation, selection, diagnosticIds, mappedRoleLevels, everyone, recordedEligible } = input;
  const { expected, levels } = computation;
  const { stewards } = expected;
  const flags = flagsOf(computation);
  const page = source.ref;
  const sources = new Map(expected.sources.map((entry) => [entry.subject as string, entry]));
  const narrowDecided = flags.narrowFiles !== null || flags.narrowHistory || flags.cannotNarrow;
  const beforeNarrowing = narrowDecided ? input.beforeNarrowing() : null;
  const mappedAbove = mappedRoleLevels.some((level) => compareLevel(level, everyone) > 0);
  const rows: RowDraft[] = [];

  const pageEntry = sources.get(page) as ResolvedComputation['expected']['sources'][number];
  const pageExpected = source.access.expectedAccess;
  const pageDiffers = differs(pageEntry.values, levels, pageExpected);
  const pageMove = movement(pageEntry.values, levels, stewards, pageExpected, beforeNarrowing);

  /** The reasons every kind of row shares. */
  const common = (move: ReturnType<typeof movement>, diff: boolean): Set<AccessReason> => {
    const reasons = new Set<AccessReason>();
    if (flags.unknownReaders) reasons.add('unknown-page');
    if (flags.publicPages) reasons.add('public-page');
    if (flags.narrowHistory) reasons.add('history-narrow-page');
    if (flags.cannotNarrow) reasons.add('cannot-express');
    if (flags.allowed) reasons.add('allowed-when-activated');
    if (move.stewardRaised) reasons.add('steward');
    if (diff && mappedAbove) reasons.add('mapped-role');
    if (move.sourceWider) reasons.add('source-wider');
    return reasons;
  };

  const narrowedRecorded = source.attachments.some((attachment) => {
    const entry = sources.get(attachment.ref);
    return !!flags.narrowFiles && !!entry && isRecordedSet(attachment.access, entry.values, recordedEligible);
  });

  const hasPageRow =
    pageDiffers ||
    flags.unknownReaders ||
    flags.recorded ||
    flags.publicPages ||
    flags.cannotNarrow ||
    flags.allowed ||
    flags.narrowFiles !== null ||
    selection.approval === 'narrow-page';
  if (hasPageRow) {
    const reasons = common(pageMove, pageDiffers);
    if (flags.recorded || narrowedRecorded) reasons.add('recorded-access');
    if (flags.narrowFiles) reasons.add('file-narrow-page');
    const action: AccessChange['action'] =
      selection.approval === 'narrow-page'
        ? 'narrow-page-access'
        : computation.expected.replaced
          ? 'replace-page-access'
          : flags.recorded && !pageMove.lowered
            ? 'accept-recorded-access'
            : pageMove.lowered && !pageMove.raised
              ? 'narrow-page-access'
              : 'change-page-access';
    const increases = computation.activationIncreases;
    rows.push({
      subject: page,
      page,
      action,
      diagnosticIds: [...new Set([...diagnosticIds.permission, ...diagnosticIds.history])].sort(compareUtf8),
      before: pageExpected,
      reasons: ordered(reasons),
      ...(increases.length > 0 && {
        activationIncreases: [...increases].sort((a, b) => compareUtf8(a.userId, b.userId)).map(({ userId, before, after }) => ({ userId, before, after })),
      }),
    });
  }

  if (selection.approval === 'expose-history') {
    const reasons = common(pageMove, pageDiffers);
    if (flags.likeHistory) reasons.add('history-like-page');
    rows.push({
      subject: page,
      page,
      action: 'expose-history',
      diagnosticIds: diagnosticIds.history,
      before: pageExpected,
      reasons: ordered(reasons),
    });
  }

  if (computation.expected.historyChoice === 'all') {
    for (const revision of source.revisions) {
      if (revision.current) continue;
      const entry = sources.get(revision.ref) as ResolvedComputation['expected']['sources'][number];
      const recorded = revision.access.expectedAccess;
      if (!differs(entry.values, levels, recorded)) continue;
      const move = movement(entry.values, levels, stewards, recorded, beforeNarrowing);
      const reasons = common(move, true);
      if (flags.likeHistory) reasons.add('history-like-page');
      if (flags.narrowFiles) reasons.add('file-narrow-page');
      if (!flags.likeHistory && !flags.narrowHistory && move.readerRaised) reasons.add('follows-page');
      const gains = levels.some((level, i) => readable(level) && !readable(entry.values[i].lo));
      rows.push({
        subject: revision.ref,
        page,
        action: gains ? 'expose-history' : 'narrow-history-access',
        diagnosticIds: diagnosticIds.history,
        // Without its own record, only a past revision read like its page takes the page's value.
        before: revision.hasRecord ? recorded : source.historyAccess === 'same-as-page' ? pageExpected : null,
        reasons: ordered(reasons),
      });
    }
  }

  for (const attachment of source.attachments) {
    const entry = sources.get(attachment.ref) as ResolvedComputation['expected']['sources'][number];
    const recorded = attachment.access.expectedAccess;
    const like = flags.likeFiles.has(attachment.ref);
    const applied =
      like ||
      flags.narrowFiles !== null ||
      flags.unknownReaders ||
      flags.publicPages ||
      flags.recorded ||
      flags.narrowHistory ||
      flags.cannotNarrow ||
      flags.allowed;
    const diff = differs(entry.values, levels, recorded);
    if (!diff && !applied) continue;
    const move = movement(entry.values, levels, stewards, recorded, beforeNarrowing);
    const reasons = common(move, diff);
    const recordedSet = flags.narrowFiles !== null && isRecordedSet(attachment.access, entry.values, recordedEligible);
    const emptied = flags.narrowFiles !== null && isUnknownSet(attachment.access, entry.values, recordedEligible);
    if ((flags.recorded && !emptied) || recordedSet) reasons.add('recorded-access');
    if (like) reasons.add('file-like-page');
    if (flags.narrowFiles) reasons.add('file-narrow-page');
    // No decision was asked of a file read like its page, yet more may now change or delete it.
    if (!like && !flags.narrowFiles && move.readerRaised) reasons.add('follows-page');
    const gains = levels.some((level, i) => compareLevel(level, entry.values[i].lo ?? 'none') > 0);
    rows.push({
      subject: attachment.ref,
      page,
      action: gains ? 'replace-attachment-access' : 'narrow-attachment-access',
      diagnosticIds: diagnosticIds.attachments.get(attachment.ref) ?? [],
      before: recorded,
      reasons: ordered(reasons),
    });
  }
  return rows;
}

export type AfterPrincipal = Readonly<{
  principal: 'person' | 'role';
  targetId: TargetId;
  level: Level;
  name: string;
  ref: AccessAfter['principals'][number]['ref'];
}>;

export const pageAfter = (everyone: Level, principals: readonly AfterPrincipal[]): AccessAfter => ({
  everyone,
  anonymous: 'none',
  linkClaimant: 'none',
  principals: [...principals]
    .sort((a, b) => compareUtf8(a.targetId, b.targetId))
    .map(({ principal, targetId, ref, name, level }) => ({ principal, targetId, ref, name, level })),
});
