import type {
  AccessChangeAcknowledgement,
  AccessChangeBlocker,
  AccessChangeCommand,
  AccessChangeDiff,
  AccessChangeExecution,
  AccessChangePlan,
  AccessChangePlanDetails,
  PrincipalNames,
} from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { getLocale } from '@paraglide/runtime.js';
import { levelLabel } from './page-access-labels';
import { displayUserName, isDeletedDisplayUser } from './page-display-user';

/**
 * The words of the permission-change review screen, as React-free functions of what the server sent: title,
 * conclusion card, binding rows, page folders, the confirmation sentence and the fingerprint that decides whether a
 * re-taken review still says what the reader was shown.
 */

export type PlanKind = AccessChangeCommand['kind'];
export type PlanView = Pick<AccessChangePlanDetails, 'hasChanges' | 'approvable' | 'diff' | 'impact' | 'risk' | 'everyoneRoleId' | 'roleNames' | 'userNames'>;
export type Tone = 'success' | 'warning' | 'danger' | 'neutral';

type Names = PrincipalNames;
type LinkShare = Extract<AccessChangeDiff, { kind: 'page-policy' }>['linkShare'];

const dateLocale = (): string => (getLocale() === 'ja' ? 'ja-JP' : 'en-US');

// ---------------------------------------------------------------------------------------------
// Times
// ---------------------------------------------------------------------------------------------

/** The reader's local time: "today 1:18" for the current calendar day, else date and time (with the year when it differs). */
export function formatPlanTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const locale = dateLocale();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return m['access_plan.time_today']({ time: date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' }) });
  return date.toLocaleString(locale, {
    year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** The time left until `expiresAt`, rounded down, with the local deadline. */
export function formatExpiry(expiresAt: string, now: Date = new Date()): string {
  const at = formatPlanTime(expiresAt, now);
  const left = new Date(expiresAt).getTime() - now.getTime();
  if (left < 60_000) return m['access_plan.expires_soon']({ at });
  if (left < 3_600_000) {
    const n = Math.floor(left / 60_000);
    return n === 1 ? m['access_plan.expires_minute']({ at }) : m['access_plan.expires_minutes']({ n, at });
  }
  const n = Math.floor(left / 3_600_000);
  return n === 1 ? m['access_plan.expires_hour']({ at }) : m['access_plan.expires_hours']({ n, at });
}

// ---------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------

export function proposerLabel(proposerId: string, actorId: string, userNames: Names['userNames'] | undefined): string {
  if (proposerId === actorId) return m['access_plan.by_you']();
  const user = userNames?.[proposerId];
  if (user && isDeletedDisplayUser(user)) return m['access_plan.by_deleted']();
  const name = user ? displayUserName(user) : '';
  return name ? m['access_plan.by_name']({ name }) : m['access_plan.by_someone']();
}

export const roleLabelOf = (id: string, names: Names): string =>
  id === names.everyoneRoleId ? m['access_plan.everyone']() : (names.roleNames[id] ?? m['access_plan.unknown_role']());

/** A user with their username, the deleted label, or "unknown user". */
export function userWithHandle(id: string, names: Names): string {
  const user = names.userNames[id];
  if (!user) return m['access_plan.unknown_user']();
  if (isDeletedDisplayUser(user)) return displayUserName(user);
  const name = displayUserName(user, m['access_plan.unknown_user']());
  return user.username ? `${name} (@${user.username})` : name;
}

// ---------------------------------------------------------------------------------------------
// Title (table T)
// ---------------------------------------------------------------------------------------------

export interface PlanSubject {
  kind: PlanKind;
  /** `null` for a page the reader may not read. */
  path: string | null;
  roleName: string | null;
  userName: string | null;
}

export function planSubject(kind: PlanKind, view: Pick<PlanView, 'diff' | 'everyoneRoleId' | 'roleNames' | 'userNames'>): PlanSubject {
  const { diff } = view;
  if (diff.kind === 'page-policy') return { kind, path: diff.path, roleName: null, userName: null };
  if (diff.kind === 'role') {
    const attributes = kind === 'role.create' ? diff.attributes.after : diff.attributes.before;
    return { kind, path: null, roleName: attributes?.displayName ?? null, userName: null };
  }
  const user = view.userNames[diff.userId];
  return {
    kind,
    path: null,
    roleName: diff.roleId === view.everyoneRoleId ? m['access_plan.everyone']() : (view.roleNames[diff.roleId] ?? null),
    userName: user ? displayUserName(user) || null : null,
  };
}

export function planTitle(subject: PlanSubject | null, tense: 'title' | 'done' = 'title'): string {
  if (!subject) return m['access_plan.title_generic']();
  const path = subject.path ?? m['access_plan.unreadable_page']();
  const role = subject.roleName ?? m['access_plan.unknown_role']();
  const user = subject.userName ?? m['access_plan.unknown_user']();
  const done = tense === 'done';
  switch (subject.kind) {
    case 'page-policy.replace':
      return done ? m['access_plan.done_page_replace']({ path }) : m['access_plan.title_page_replace']({ path });
    case 'page-policy.inherit':
      return done ? m['access_plan.done_page_inherit']({ path }) : m['access_plan.title_page_inherit']({ path });
    case 'role.create':
      return done ? m['access_plan.done_role_create']({ role }) : m['access_plan.title_role_create']({ role });
    case 'role.update':
      return done ? m['access_plan.done_role_update']({ role }) : m['access_plan.title_role_update']({ role });
    case 'role.delete':
      return done ? m['access_plan.done_role_delete']({ role }) : m['access_plan.title_role_delete']({ role });
    case 'membership.add':
      return done ? m['access_plan.done_membership_add']({ user, role }) : m['access_plan.title_membership_add']({ user, role });
    case 'membership.remove':
      return done ? m['access_plan.done_membership_remove']({ user, role }) : m['access_plan.title_membership_remove']({ user, role });
  }
}

// ---------------------------------------------------------------------------------------------
// Conclusion card (table C)
// ---------------------------------------------------------------------------------------------

export interface Conclusion {
  rule: string;
  tone: Tone;
  headline: string;
  lines: string[];
}

export const peopleCount = (n: number): string => (n === 1 ? m['access_plan.people_one']() : m['access_plan.people']({ n }));
export const pagesCount = (n: number): string => (n === 1 ? m['access_plan.pages_count_one']() : m['access_plan.pages_count']({ n }));

/** The page count is only claimed when every counted person loses (or gains) every governed page, or there is one person. */
function readSentence(side: 'lose' | 'gain', people: number, pairs: number | null, governed: number | null): string {
  let pages: number | null = null;
  if (pairs !== null && governed !== null && pairs === people * governed) pages = governed;
  else if (pairs !== null && people === 1) pages = pairs;
  const who = peopleCount(people);
  if (pages === null || pages === 0) return side === 'lose' ? m['access_plan.concl_losing']({ people: who }) : m['access_plan.concl_gaining']({ people: who });
  const what = pagesCount(pages);
  return side === 'lose'
    ? m['access_plan.concl_losing_pages']({ people: who, pages: what })
    : m['access_plan.concl_gaining_pages']({ people: who, pages: what });
}

/** A link level as the verb of a sentence; a link never gives more than edit. */
function linkLevelWord(level: LinkShare['after']): string {
  if (level === 'edit') return m['access_plan.link_level_edit']();
  if (level === 'comment') return m['access_plan.link_level_comment']();
  return m['access_plan.link_level_read']();
}

const linkWidens = (link: LinkShare): boolean => link.change === 'enabled' || link.change === 'raised';

function blockerText(blocker: AccessChangeBlocker): string {
  if (!('code' in blocker)) return m['access_plan.blocker_restore']();
  if (blocker.code === 'IMPACT_INCOMPLETE') return m['access_plan.blocker_impact_incomplete']();
  if (blocker.code === 'NO_CHANGES') return m['access_plan.blocker_no_changes']();
  if (blocker.reason === 'already-managerless') return m['access_plan.blocker_already_managerless']();
  if (blocker.reason === 'no-exact-user-manager') return m['access_plan.blocker_no_exact_user_manager']();
  return m['access_plan.blocker_transition']();
}

const failedReason: Record<NonNullable<AccessChangeExecution['failureCode']>, () => string> = {
  'plan-stale': () => m['access_plan.failed_plan_stale'](),
  'authorization-lost': () => m['access_plan.failed_authorization_lost'](),
  'no-actionable-manager': () => m['access_plan.failed_no_actionable_manager'](),
  'approver-loses-manage': () => m['access_plan.failed_approver_loses_manage'](),
  'evaluation-unavailable': () => m['access_plan.failed_evaluation_unavailable'](),
  'command-rejected': () => m['access_plan.failed_command_rejected'](),
  'recovery-closed': () => m['access_plan.failed_recovery_closed'](),
};

function failedNext(code: AccessChangeExecution['failureCode']): string {
  switch (code) {
    case 'command-rejected':
      return m['access_plan.next_command_rejected']();
    case 'no-actionable-manager':
      return m['access_plan.next_no_actionable_manager']();
    case 'approver-loses-manage':
      return m['access_plan.next_approver_loses_manage']();
    case 'recovery-closed':
      return m['access_plan.next_recovery_closed']();
    default:
      return m['access_plan.next_repropose']();
  }
}

const staleReasonText: Record<NonNullable<AccessChangePlan['staleReason']>, () => string> = {
  'no-actionable-manager': () => m['access_plan.stale_no_actionable_manager'](),
  'evidence-changed': () => m['access_plan.stale_evidence_changed'](),
  'restore-source-conflict': () => m['access_plan.stale_restore_source_conflict'](),
};

export interface ConclusionInput {
  plan: Pick<AccessChangePlan, 'state' | 'staleReason' | 'execution'>;
  /** `null` when the reader may not see the plan's content. */
  kind: PlanKind | null;
  view: PlanView | null;
  actorIsProposer: boolean;
  now?: Date;
}

function stateConclusion({ plan, kind, view, now = new Date() }: ConclusionInput): Conclusion {
  const execution = plan.execution;
  const card = (headline: string, lines: string[] = [], tone: Tone = 'warning'): Conclusion => ({ rule: 'C-1', tone, headline, lines });
  switch (plan.state) {
    case 'proposed':
      return card(m['access_plan.state_proposed'](), [], 'neutral');
    case 'executing': {
      const retryAt = execution?.retryAt ? formatPlanTime(execution.retryAt, now) : null;
      if (execution?.pendingReason === 'recovery-required') return card(m['access_plan.state_executing'](), [m['access_plan.executing_recovery_required']()]);
      if (execution?.pendingReason === 'evaluation-unavailable') {
        const lines = [m['access_plan.executing_evaluation_unavailable']()];
        if (retryAt) lines.push(m['access_plan.executing_retry_at']({ at: retryAt }));
        return card(m['access_plan.state_executing'](), lines);
      }
      return card(m['access_plan.state_executing'](), retryAt ? [m['access_plan.executing_until']({ at: retryAt })] : []);
    }
    case 'completed': {
      const headline = kind && view ? planTitle(planSubject(kind, view), 'done') : m['access_plan.state_completed']();
      const note = execution?.outcome === 'applied-then-superseded' ? m['access_plan.completed_superseded']() : m['access_plan.completed_applied']();
      return card(headline, [note], 'success');
    }
    case 'failed': {
      const code = execution?.failureCode ?? null;
      return card(m['access_plan.state_failed'](), [code === null ? m['access_plan.failed_unknown']() : failedReason[code](), failedNext(code)]);
    }
    case 'stale': {
      const reason = plan.staleReason;
      const lines = reason === null ? [] : [staleReasonText[reason]()];
      if (reason !== 'restore-source-conflict')
        lines.push(reason === 'no-actionable-manager' ? m['access_plan.next_no_actionable_manager']() : m['access_plan.next_repropose']());
      return card(m['access_plan.state_stale'](), lines);
    }
    case 'expired':
      return card(m['access_plan.state_expired'](), [m['access_plan.next_repropose']()]);
    case 'rejected':
      return card(m['access_plan.state_rejected']());
  }
}

type PageDiff = Extract<AccessChangeDiff, { kind: 'page-policy' }>;

const RANK: Record<string, number> = { none: 0, read: 1, comment: 2, edit: 3, manage: 4 };

/**
 * How the rows other than the link holder's change. `unclear` is a user row that appears or disappears, which can go
 * either way; a Role row that is missing grants nothing.
 */
function otherRows({ bindings }: PageDiff): { narrow: boolean; widen: boolean; unclear: boolean } {
  const levels = (side: PageDiff['bindings']['before']) =>
    new Map(side.filter((b) => b.principalType !== 'linkClaimant').map((b) => [`${b.principalType}:${b.principalId}`, b.level]));
  const before = levels(bindings.before);
  const after = levels(bindings.after);
  const result = { narrow: false, widen: false, unclear: false };
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const from = before.get(key);
    const to = after.get(key);
    if (from === to) continue;
    if (key.startsWith('user:') && (from === undefined || to === undefined)) result.unclear = true;
    else if ((RANK[to ?? 'none'] ?? 0) > (RANK[from ?? 'none'] ?? 0)) result.widen = true;
    else result.narrow = true;
  }
  return result;
}

/**
 * Whether approving counts who came in through the link and drops that record: the server does so when the Page leaves
 * or joins the permissions above, and when the new permissions have no link share.
 */
export const claimsRetire = ({ policyState, linkShare }: PageDiff): boolean =>
  linkShare.before !== null && (policyState.before !== policyState.after || linkShare.after === null);

/** The record is dropped although the link still gives as much or more, so who came in by it may no longer open the Page. */
const claimsRevoked = (diff: PageDiff): boolean => claimsRetire(diff) && (diff.linkShare.change === 'unchanged' || diff.linkShare.change === 'raised');

/** Whether the change can cut off or admit people who come in by a link: the counts of people leave them out, those of pages do not. */
const linkHoldersAffected = (diff: PageDiff): boolean => diff.linkShare.change !== 'unchanged' || claimsRevoked(diff);

type LinkCut = { kind: 'closed' | 'may-close' | 'kept' } | { kind: 'lowered'; level: LinkShare['after'] };

/**
 * What is left for people who came in through the link once it is stopped, lowered or forgotten. `everyone` includes
 * them, so they never fall below what it may do. `null` when the change takes nothing from them.
 */
function linkCut(diff: PageDiff, everyoneRoleId: string): LinkCut | null {
  const { before, after, change } = diff.linkShare;
  if (before === null || !(change === 'disabled' || change === 'lowered' || claimsRevoked(diff))) return null;
  const everyone = diff.bindings.after.find((b) => b.principalType === 'role' && b.principalId === everyoneRoleId)?.level ?? 'none';
  // A forgotten record leaves nothing of the link to those who came in by it, whatever the new link gives.
  const byLink = change === 'lowered' && after !== null && !claimsRetire(diff) ? after : 'none';
  const kept = (RANK[byLink] ?? 0) > (RANK[everyone] ?? 0) ? byLink : everyone;
  if (kept === 'none') return { kind: change === 'disabled' ? 'closed' : 'may-close' };
  if ((RANK[kept] ?? 0) >= (RANK[before] ?? 0)) return { kind: 'kept' };
  return { kind: 'lowered', level: kept === 'comment' ? 'comment' : 'read' };
}

/** Whether everyone, and so whoever came in by a link, may still open the Page after the change. */
export const everyoneReads = (diff: PageDiff, everyoneRoleId: string): boolean =>
  diff.bindings.after.some((b) => b.principalType === 'role' && b.principalId === everyoneRoleId && b.level !== 'none');

/** What a changed link means for the people who come in by it; a link that stays as it is says nothing here. */
function linkShareLine(diff: PageDiff, everyoneRoleId: string): string | null {
  if (linkWidens(diff.linkShare)) return m['access_plan.link_enabled']({ level: linkLevelWord(diff.linkShare.after) });
  return diff.linkShare.change === 'unchanged' ? null : linkCutLine(linkCut(diff, everyoneRoleId));
}

function linkCutLine(cut: LinkCut | null): string | null {
  switch (cut?.kind) {
    case 'closed':
      return m['access_plan.link_disabled']();
    case 'may-close':
      return m['access_plan.link_may_close']();
    case 'kept':
      return m['access_plan.link_kept']();
    case 'lowered':
      return m['access_plan.link_lowered']({ level: linkLevelWord(cut.level) });
    default:
      return null;
  }
}

/** The server also flags a stopped or lowered link as narrowing; with `everyone` keeping its holders, only the other rows count. */
function contractsSomeone({ diff, risk, everyoneRoleId }: PlanView): boolean {
  if (!risk.contracts || diff.kind !== 'page-policy' || linkCut(diff, everyoneRoleId)?.kind !== 'kept') return risk.contracts;
  const { narrow, unclear } = otherRows(diff);
  return narrow || unclear;
}

function effectConclusion({ kind, view }: ConclusionInput & { view: PlanView }): Conclusion {
  const { impact } = view;
  const risk = { ...view.risk, contracts: contractsSomeone(view) };
  const card = (rule: string, tone: Tone, headline: string, lines: string[] = []): Conclusion => ({ rule, tone, headline, lines });
  if (!view.hasChanges) return card('C-2', 'neutral', m['access_plan.concl_no_changes']());
  if (!impact.complete) return card('C-3', 'warning', m['access_plan.concl_incomplete'](), [m['access_plan.concl_incomplete_next']()]);
  if (!view.approvable) return card('C-4', 'warning', m['access_plan.concl_not_approvable'](), impact.blockers.map(blockerText));
  if (kind === 'role.create') return card('C-5', 'success', m['access_plan.concl_role_create'](), [m['access_plan.concl_role_create_next']()]);

  const { usersLosingRead, usersGainingRead, governedPageCount } = impact.counts;
  // A page count worked out from pairs that include link holders would not belong to the people counted.
  const mixed = view.diff.kind === 'page-policy' && linkHoldersAffected(view.diff);
  const pageUserPairsLosingRead = mixed ? null : impact.counts.pageUserPairsLosingRead;
  const pageUserPairsGainingRead = mixed ? null : impact.counts.pageUserPairsGainingRead;
  if (impact.countsVisibility === 'admin' && usersLosingRead !== null && usersGainingRead !== null) {
    if (usersLosingRead >= 1 && usersGainingRead >= 1)
      return card('C-6', 'warning', m['access_plan.concl_both']({ lose: peopleCount(usersLosingRead), gain: peopleCount(usersGainingRead) }));
    if (usersLosingRead >= 1)
      return card(
        'C-7',
        'danger',
        readSentence('lose', usersLosingRead, pageUserPairsLosingRead, governedPageCount),
        risk.expands ? [m['access_plan.also_expands']()] : [],
      );
    if (usersGainingRead >= 1)
      return card(
        'C-8',
        risk.contracts ? 'warning' : 'success',
        readSentence('gain', usersGainingRead, pageUserPairsGainingRead, governedPageCount),
        risk.contracts ? [m['access_plan.also_contracts']()] : [],
      );
  }
  if (impact.countsVisibility === 'admin') {
    const page = view.diff.kind === 'page-policy' ? view.diff : null;
    // Nobody counted reads more or less, yet the link may: the counts leave out whoever comes in through it.
    const link = page && usersLosingRead === 0 && usersGainingRead === 0 ? linkShareLine(page, view.everyoneRoleId) : null;
    if (page && link !== null) {
      const { narrow, widen, unclear } = otherRows(page);
      const lines = [...(widen ? [m['access_plan.also_expands']()] : []), ...(narrow ? [m['access_plan.also_contracts']()] : [])];
      if (unclear) lines.push(m['access_plan.others_change']());
      const kept = linkCut(page, view.everyoneRoleId)?.kind === 'kept';
      return card('C-12', linkWidens(page.linkShare) || (kept && !narrow) ? 'warning' : 'danger', link, lines);
    }
    const revoked = page && claimsRevoked(page) ? linkCut(page, view.everyoneRoleId) : null;
    if (revoked !== null && revoked.kind !== 'kept') {
      const lines = [...(risk.expands ? [m['access_plan.also_expands']()] : []), ...(risk.contracts ? [m['access_plan.also_contracts']()] : [])];
      return card(risk.expands || risk.contracts ? 'C-9' : 'C-11', 'warning', linkCutLine(revoked) ?? '', lines);
    }
    if (risk.expands || risk.contracts) {
      const headline = risk.expands
        ? risk.contracts
          ? m['access_plan.concl_same_readers_both']()
          : m['access_plan.concl_same_readers_expands']()
        : m['access_plan.concl_same_readers_contracts']();
      return card('C-9', risk.contracts ? 'danger' : 'success', headline);
    }
    return card('C-11', 'success', m['access_plan.concl_no_effect']());
  }
  if (risk.expands && risk.contracts) return card('C-10', 'danger', m['access_plan.concl_direction_both']());
  if (risk.expands) return card('C-10', 'success', m['access_plan.concl_direction_expands']());
  if (risk.contracts) return card('C-10', 'danger', m['access_plan.concl_direction_contracts']());
  return card('C-10', 'neutral', m['access_plan.concl_direction_none']());
}

/** The rows of table C that speak of numbers of people, or of their being the same people. */
const PEOPLE_RULES = new Set(['C-6', 'C-7', 'C-8', 'C-9', 'C-11', 'C-12']);
const LOSING_MANAGE_RULES = new Set(['C-6', 'C-7', 'C-8', 'C-9', 'C-12']);

/** The one card of the screen: the first row of table C that applies, with the lines that complete its headline. */
export function planConclusion(input: ConclusionInput): Conclusion {
  const { view, plan, actorIsProposer } = input;
  if (plan.state !== 'proposed' || !view) return stateConclusion(input);
  const conclusion = effectConclusion({ ...input, view });
  const { rule } = conclusion;
  let { tone } = conclusion;
  const lines = [...conclusion.lines];
  let { headline } = conclusion;
  const { diff, risk, impact } = view;
  if (diff.kind === 'page-policy') {
    const link = linkShareLine(diff, view.everyoneRoleId);
    if (link && rule !== 'C-12') lines.push(link);
    const revoked = claimsRevoked(diff) ? linkCut(diff, view.everyoneRoleId) : null;
    const revokedLine = revoked?.kind === 'kept' ? null : linkCutLine(revoked);
    if (revokedLine !== null && (PEOPLE_RULES.has(rule) || rule === 'C-10') && headline !== revokedLine) {
      // A reader without counts would otherwise be told that nobody gains or loses anything.
      if (rule === 'C-10' && !risk.expands && !risk.contracts) {
        headline = revokedLine;
        tone = 'warning';
      } else lines.push(revokedLine);
    }
    // Turning a link on or up cuts nobody off, so its holders go unmentioned unless their record is dropped.
    if (PEOPLE_RULES.has(rule)) {
      if (claimsRetire(diff)) lines.push(m['access_plan.link_checked_on_approval']());
      else if (diff.linkShare.change === 'lowered') lines.push(m['access_plan.link_not_counted']());
    }
  }
  const { usersLosingManage } = impact.counts;
  if (usersLosingManage !== null && usersLosingManage >= 1 && LOSING_MANAGE_RULES.has(rule)) {
    lines.push(m['access_plan.losing_manage']({ n: usersLosingManage }));
    if (rule === 'C-8' || rule === 'C-9' || rule === 'C-12') tone = 'danger';
  }
  if (risk.approverLosesManage === false) lines.push(m['access_plan.approver_keeps']());
  if (risk.approverLosesManage === true) lines.push(m['access_plan.approver_loses']());
  if (risk.proposerLosesManage === true && !actorIsProposer) lines.push(m['access_plan.proposer_loses']());
  if (impact.countsVisibility === 'admin-only' && rule !== 'C-5') lines.push(m['access_plan.counts_admin_only']());
  return { rule, tone, headline, lines };
}

// ---------------------------------------------------------------------------------------------
// Binding rows
// ---------------------------------------------------------------------------------------------

type Bindings = Extract<AccessChangeDiff, { kind: 'page-policy' }>['bindings'];
type PrincipalType = Bindings['before'][number]['principalType'];

export interface BindingRow {
  key: string;
  principalType: PrincipalType;
  principalId: string;
  name: string;
  before: string | null;
  after: string | null;
  /** `changed`: a user row that is missing on one side, where the row alone does not say whether it widens or narrows. */
  direction: 'up' | 'down' | 'same' | 'changed';
  beforeText: string;
  afterText: string;
}

export function mergeBindingRows(bindings: Bindings, names: Names): BindingRow[] {
  const rows = new Map<string, { principalType: PrincipalType; principalId: string; before: string | null; after: string | null }>();
  for (const side of ['before', 'after'] as const) {
    for (const binding of bindings[side]) {
      const key = `${binding.principalType}:${binding.principalId}`;
      const row = rows.get(key) ?? { principalType: binding.principalType, principalId: binding.principalId, before: null, after: null };
      row[side] = binding.level;
      rows.set(key, row);
    }
  }
  const nameOf = (type: PrincipalType, id: string): string => {
    if (type === 'linkClaimant') return m['edit.page_access.principal_link_holder']();
    if (type === 'user') return m['access_plan.principal_user']({ name: userWithHandle(id, names) });
    if (id === names.everyoneRoleId) return m['access_plan.everyone']();
    return m['access_plan.principal_role']({ name: roleLabelOf(id, names) });
  };
  const group = (row: { principalType: PrincipalType; principalId: string }): number =>
    row.principalType === 'role' ? (row.principalId === names.everyoneRoleId ? 0 : 1) : row.principalType === 'user' ? 2 : 3;

  return [...rows.entries()]
    .map(([key, row]) => {
      // A missing user binding is "not set" (the Roles decide), a missing Role or link binding grants nothing.
      const absentText = row.principalType === 'user' ? m['access_plan.unspecified']() : m['edit.page_access.level_none']();
      const beforeRank = row.before === null ? 0 : (RANK[row.before] ?? 0);
      const afterRank = row.after === null ? 0 : (RANK[row.after] ?? 0);
      const beforeText = row.before === null ? absentText : levelLabel(row.before);
      const afterText = row.after === null ? absentText : levelLabel(row.after);
      // While a user has no binding of their own, their Roles and `everyone` decide, so it cannot be ranked.
      const unranked = row.principalType === 'user' && (row.before === null || row.after === null);
      const direction: BindingRow['direction'] = beforeText === afterText ? 'same' : unranked ? 'changed' : afterRank > beforeRank ? 'up' : 'down';
      return { key, ...row, name: nameOf(row.principalType, row.principalId), direction, beforeText, afterText };
    })
    .sort((a, b) => group(a) - group(b) || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------------------------

export interface PageEntry {
  pageId: string;
  path: string;
  label: string;
  isBase: boolean;
}

export interface PageFolder {
  folder: string;
  pages: PageEntry[];
  open: boolean;
}

/** Pages grouped by the folder directly under `basePath`; the base page and its direct pages form the base's own group. */
export function groupPagesByFolder(pages: ReadonlyArray<{ pageId: string; path: string }>, basePath: string): PageFolder[] {
  const baseDir = basePath.endsWith('/') ? basePath : `${basePath}/`;
  const baseBare = baseDir === '/' ? '/' : baseDir.slice(0, -1);
  const groups = new Map<string, PageEntry[]>();
  for (const page of pages) {
    const isBase = page.path === basePath || page.path === baseDir || page.path === baseBare;
    let folder = baseDir;
    let label = page.path;
    if (!isBase && page.path.startsWith(baseDir)) {
      const rest = page.path.slice(baseDir.length);
      const segments = rest.replace(/\/$/, '').split('/');
      if (segments.length > 1) folder = `${baseDir}${segments[0]}/`;
      label = page.path.slice(folder.length);
    }
    const entry = { pageId: page.pageId, path: page.path, label: isBase ? m['access_plan.this_page']() : label, isBase };
    groups.set(folder, [...(groups.get(folder) ?? []), entry]);
  }
  const ordered = [...groups.entries()].sort(([a], [b]) => (a === baseDir ? -1 : b === baseDir ? 1 : a.localeCompare(b)));
  return ordered.map(([folder, entries]) => ({
    folder,
    pages: entries.sort((a, b) => Number(b.isBase) - Number(a.isBase) || a.path.localeCompare(b.path)),
    open: ordered.length === 1 || entries.length <= 2,
  }));
}

export interface PagesSection {
  heading: string;
  folders: PageFolder[];
  /** The counts of the folders are of the shown pages only. */
  partial: boolean;
  hiddenCount: number;
  retainedChildAnchorCount: number;
}

/** `null` when there is no page to show. */
export function pagesSection(view: Pick<PlanView, 'diff' | 'impact'>, kind: PlanKind): PagesSection | null {
  const { diff, impact } = view;
  const { pages, hiddenCount, displayTruncated, counts } = impact;
  const governed = counts.governedPageCount;
  if (governed === 0 || (pages.length === 0 && hiddenCount === 0 && !displayTruncated)) return null;

  let heading: string;
  const total = governed ?? (displayTruncated ? null : pages.length + hiddenCount);
  if (total === null) heading = m['access_plan.pages_heading_partial']();
  else heading = total === 1 ? m['access_plan.pages_heading_one']() : m['access_plan.pages_heading']({ n: total });
  if (governed !== null && kind === 'membership.add' && counts.pageUserPairsGainingRead === governed) heading = m['access_plan.pages_heading_gaining']();
  if (governed !== null && kind === 'membership.remove' && counts.pageUserPairsLosingRead === governed) heading = m['access_plan.pages_heading_losing']();

  const basePath = diff.kind === 'page-policy' ? (diff.path ?? '/') : '/';
  return {
    heading,
    folders: groupPagesByFolder(pages, basePath),
    partial: displayTruncated,
    hiddenCount,
    retainedChildAnchorCount: diff.kind === 'page-policy' ? (counts.retainedChildAnchorCount ?? 0) : 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Confirmation (table A)
// ---------------------------------------------------------------------------------------------

/** The one confirmation sentence for every required acknowledgement, or `null` when none is required. */
export function acknowledgementSentence(
  required: readonly AccessChangeAcknowledgement[],
  input: { view: Pick<PlanView, 'diff' | 'impact' | 'everyoneRoleId'>; actorIsProposer: boolean },
): string | null {
  if (required.length === 0) return null;
  const { view, actorIsProposer } = input;
  const { diff, impact } = view;
  const { usersGainingRead, usersLosingRead } = impact.counts;
  const has = (id: AccessChangeAcknowledgement) => required.includes(id);
  const phrases: string[] = [];
  let unclear = false;
  const link = diff.kind === 'page-policy' ? diff.linkShare : null;
  const cut = diff.kind === 'page-policy' ? linkCut(diff, view.everyoneRoleId) : null;
  // A link phrase speaks only of who comes in by the link, so it never stands in for what the other rows do.
  const others = diff.kind === 'page-policy' ? otherRows(diff) : null;
  if (has('scope-expands')) {
    const counted = usersGainingRead !== null && usersGainingRead >= 1;
    const widens = link !== null && linkWidens(link);
    if (counted) phrases.push(m['access_plan.ack_gain']({ people: peopleCount(usersGainingRead) }));
    if (widens) phrases.push(m['access_plan.ack_link']({ level: linkLevelWord(link.after) }));
    if (!counted) {
      if (others?.widen) phrases.push(m['access_plan.ack_expands']());
      else if (others?.unclear) unclear = true;
      // Lowering a user's own level on a link-shared Page is flagged as widening too, with no row that widens to name.
      else if (!widens && link?.change !== 'lowered' && link?.change !== 'disabled') phrases.push(m['access_plan.ack_expands']());
    }
  }
  if (has('scope-contracts')) {
    const counted = usersLosingRead !== null && usersLosingRead >= 1;
    if (counted) phrases.push(m['access_plan.ack_lose']({ people: peopleCount(usersLosingRead) }));
    const narrowsLink = link?.change === 'disabled' || link?.change === 'lowered';
    if (narrowsLink && cut?.kind === 'closed') phrases.push(m['access_plan.ack_link_disabled']());
    else if (narrowsLink && cut?.kind === 'may-close') phrases.push(m['access_plan.ack_link_may_close']());
    else if (narrowsLink && cut?.kind === 'lowered') phrases.push(m['access_plan.ack_link_lowered']({ level: linkLevelWord(cut.level) }));
    else if (narrowsLink) phrases.push(m['access_plan.ack_link_changes']());
    if (!counted) {
      if (others?.narrow) phrases.push(m['access_plan.ack_contracts']());
      else if (others?.unclear) unclear = true;
      else if (!narrowsLink) phrases.push(m['access_plan.ack_contracts']());
    }
  }
  if (unclear) phrases.push(m['access_plan.ack_others_change']());
  if (has('approver-loses-manage')) phrases.push(m['access_plan.ack_approver_loses_manage']());
  if (has('proposer-loses-manage')) {
    if (!actorIsProposer) phrases.push(m['access_plan.ack_proposer_loses_manage']());
    else if (!has('approver-loses-manage')) phrases.push(m['access_plan.ack_approver_loses_manage']());
  }
  if (diff.kind === 'page-policy' && claimsRevoked(diff)) {
    if (cut?.kind === 'may-close') phrases.push(m['access_plan.ack_link_may_close']());
    else if (cut?.kind === 'lowered') phrases.push(m['access_plan.ack_link_lowered']({ level: linkLevelWord(cut.level) }));
  }
  if (has('inheritance-changes')) {
    const inherits = diff.kind === 'page-policy' && diff.policyState.after === 'inherited';
    phrases.push(inherits ? m['access_plan.ack_inherit_follow']() : m['access_plan.ack_inherit_own']());
  }
  const joined = getLocale() === 'ja' ? phrases.join('と、') : new Intl.ListFormat('en').format(phrases);
  return m['access_plan.ack_sentence']({ phrases: joined });
}

// ---------------------------------------------------------------------------------------------
// Fingerprint
// ---------------------------------------------------------------------------------------------

const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};

/**
 * What a review says that the reader sees or confirms. A re-taken review with the same fingerprint may be approved
 * without asking again; `evaluatedAt`, `reviewId`, `digest` and `validUntil` differ every time and are left out.
 */
export function reviewFingerprint(
  review: Pick<PlanView, 'diff' | 'hasChanges' | 'approvable' | 'impact'> & { requiredAcknowledgements: readonly string[] },
): string {
  const { impact } = review;
  return stable({
    requiredAcknowledgements: [...review.requiredAcknowledgements].sort(),
    diff: review.diff,
    hasChanges: review.hasChanges,
    approvable: review.approvable,
    impact: {
      counts: impact.counts,
      complete: impact.complete,
      truncated: impact.truncated,
      unstable: impact.unstable,
      hiddenCount: impact.hiddenCount,
      displayTruncated: impact.displayTruncated,
      pages: [...impact.pages].sort((a, b) => a.pageId.localeCompare(b.pageId)).map((page) => [page.pageId, page.path]),
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------------------------

export type AccessChangeOp = 'review' | 'approve' | 'resume' | 'reject';

export const opLabel = (op: AccessChangeOp): string =>
  ({
    review: () => m['access_plan.op_review'](),
    approve: () => m['access_plan.op_approve'](),
    resume: () => m['access_plan.op_resume'](),
    reject: () => m['access_plan.op_reject'](),
  })[op]();

const REFUSALS: Record<string, () => string> = {
  REVIEW_STALE: () => m['access_plan.refused_review_stale'](),
  PLAN_STALE: () => m['access_plan.state_stale'](),
  PLAN_EXPIRED: () => m['access_plan.state_expired'](),
  PLAN_REJECTED: () => m['access_plan.state_rejected'](),
  NO_ACTIONABLE_MANAGER: () => m['access_plan.blocker_transition'](),
  IMPACT_INCOMPLETE: () => m['access_plan.refused_impact_incomplete'](),
  NO_CHANGES: () => m['access_plan.concl_no_changes'](),
  RATE_LIMITED: () => m['access_plan.refused_rate_limited'](),
  IMPACT_BUSY: () => m['access_plan.refused_impact_busy'](),
  AUTHORIZATION_UNAVAILABLE: () => m['access_plan.refused_authorization_unavailable'](),
  AUTHORIZATION_OPERATION_IN_PROGRESS: () => m['access_plan.refused_in_progress'](),
  PAGE_NOT_GRANTED: () => m['access_plan.refused_forbidden'](),
  PAGE_NOT_FOUND: () => m['access_plan.refused_forbidden'](),
  ADMIN_REQUIRED: () => m['access_plan.refused_forbidden'](),
  NOT_FOUND: () => m['access_plan.refused_forbidden'](),
  WEB_APPROVAL_REQUIRED: () => m['access_plan.refused_web_session'](),
  AUTHENTICATION_REQUIRED: () => m['access_plan.refused_web_session'](),
};

/** A refusal in words; the server's code is never shown. */
export const refusalText = (code: string): string => (Object.hasOwn(REFUSALS, code) ? REFUSALS[code]() : m['access_plan.refused_other']());
