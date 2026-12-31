'use client';

import type { AccessChangePlan } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { getLocale } from '@paraglide/runtime.js';
import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, type Ref, useEffect, useRef, useState } from 'react';
import { pageAccessProgressText } from '@/components/editor/page-access-operation-recovery';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { formatPlanTime, type PlanKind, planTitle } from '@/lib/access-change-plan-title';
import {
  acknowledgementSentence,
  type Conclusion,
  claimsRetire,
  everyoneReads,
  formatExpiry,
  mergeBindingRows,
  opLabel,
  type PagesSection,
  type PlanView,
  pagesCount,
  pagesSection,
  planConclusion,
  planSubject,
  proposerLabel,
  refusalText,
  roleLabelOf,
  type Tone,
  userWithHandle,
} from '@/lib/access-change-plan-view';
import { linkClaimRetirementCopy } from '@/lib/link-claim-retirement-copy';
import { pagePathToHref } from '@/lib/page-path';
import { type LastResult, useAccessChangePlanRunner } from '@/lib/use-access-change-plans';
import { useAuth } from '@/lib/use-auth';
import { isEndedPageAccessProgress, usePageAccessOperationProgress } from '@/lib/use-page-access';

/**
 * The review screen of a permission-change plan. Every button is shown from the plan's `capabilities`; the only
 * thing kept on this side is the review on the screen and the confirmation ticked for what it says, and both are
 * dropped whenever the actor, the plan or the content changes.
 */

type Diff = PlanView['diff'];
type PageDiff = Extract<Diff, { kind: 'page-policy' }>;

const BUTTON_CLASS = 'h-11 w-full @[560px]:w-auto';

function Box({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="min-w-0 space-y-2 rounded-lg border p-4">
      <h2 className="text-sm font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function Terms({ items }: { items: Array<[string, ReactNode]> }) {
  return (
    <dl className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-1 text-sm @[560px]:grid-cols-[9rem_minmax(0,1fr)]">
      {items.map(([term, value]) => (
        <div key={term} className="contents">
          <dt className="text-muted-foreground">{term}</dt>
          <dd className="mb-1 min-w-0 @[560px]:mb-0">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

const TONES: Record<Tone, { box: string; text: string; Icon: typeof Info }> = {
  success: { box: 'border-green-200 bg-green-50 dark:border-green-900 dark:bg-green-950', text: 'text-green-800 dark:text-green-300', Icon: CircleCheck },
  warning: { box: 'border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950', text: 'text-amber-800 dark:text-amber-300', Icon: TriangleAlert },
  danger: { box: 'border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-950', text: 'text-red-800 dark:text-red-300', Icon: CircleAlert },
  neutral: { box: 'border-border bg-muted', text: 'text-foreground', Icon: Info },
};

function ConclusionCard({ conclusion, ref }: { conclusion: Conclusion; ref: Ref<HTMLElement> }) {
  const { box, text, Icon } = TONES[conclusion.tone];
  return (
    <section
      ref={ref}
      tabIndex={-1}
      className={`flex min-w-0 gap-3 rounded-lg border p-4 ${box}`}
      data-testid="access-plan-status"
      data-rule={conclusion.rule}
      aria-live="polite"
    >
      <Icon className={`mt-0.5 size-5 shrink-0 ${text}`} aria-hidden="true" />
      <div className="min-w-0 space-y-1">
        <p className={`text-base font-semibold ${text}`}>{conclusion.headline}</p>
        {conclusion.lines.map((line) => (
          <p key={line} className="text-sm">
            {line}
          </p>
        ))}
      </div>
    </section>
  );
}

/** `null` for the wiki-wide settings, which have their own sentence. */
const sourceText = (source: PageDiff['inheritedSource']['before']): string | null => {
  if (source === null || source.kind === 'root') return null;
  return source.path ?? m['access_plan.unreadable_page']();
};

function inheritanceSentence(diff: PageDiff, done: boolean): string {
  if (done) {
    const explicit = diff.policyState.after === 'explicit';
    const source = sourceText(explicit ? diff.inheritedSource.before : diff.inheritedSource.after);
    if (explicit) return source === null ? m['access_plan.done_leaving_inherit_root']() : m['access_plan.done_leaving_inherit']({ source });
    return source === null ? m['access_plan.done_joining_inherit_root']() : m['access_plan.done_joining_inherit']({ source });
  }
  if (diff.policyState.after === 'explicit') {
    const source = sourceText(diff.inheritedSource.before);
    return source === null ? m['access_plan.leaving_inherit_root']() : m['access_plan.leaving_inherit']({ source });
  }
  const source = sourceText(diff.inheritedSource.after);
  return source === null ? m['access_plan.joining_inherit_root']() : m['access_plan.joining_inherit']({ source });
}

const LEVEL_CHANGE_CLASS = {
  up: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  down: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  same: '',
  changed: '',
};
// Only a coloured level is padded, so an uncoloured one ends where the other rows do.
const BADGE_CLASS = 'rounded px-2 py-0.5';

function PageChange({ diff, view, done }: { diff: PageDiff; view: PlanView; done: boolean }) {
  const rows = mergeBindingRows(diff.bindings, view);
  const { before, after } = diff.policyState;
  return (
    <Box title={m['access_plan.who_heading']()}>
      <ul className="divide-y text-sm">
        {rows.map((row) => (
          <li key={row.key} className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-1 py-2 @[560px]:grid-cols-[minmax(0,1fr)_auto] @[560px]:items-center">
            <span className="min-w-0">{row.name}</span>
            {row.direction === 'same' ? (
              <span className="text-muted-foreground">{m['access_plan.unchanged']({ level: row.afterText })}</span>
            ) : (
              <span>
                <span aria-hidden="true">
                  <span className="text-muted-foreground">{row.beforeText}</span> →{' '}
                  <span className={`font-semibold ${row.direction === 'changed' ? '' : BADGE_CLASS} ${LEVEL_CHANGE_CLASS[row.direction]}`}>
                    {row.afterText}
                  </span>
                </span>
                <span className="sr-only">{m['access_plan.changed_from_to']({ before: row.beforeText, after: row.afterText })}</span>
              </span>
            )}
          </li>
        ))}
      </ul>
      {before !== after && <p className="text-muted-foreground text-sm">{inheritanceSentence(diff, done)}</p>}
    </Box>
  );
}

type RoleAttributes = NonNullable<Extract<Diff, { kind: 'role' }>['attributes']['before']>;

const attributeText = (value: string | number | null): string => (value === null || value === '' ? m['access_plan.none']() : String(value));
const statusText = (status: RoleAttributes['status']): string => (status === 'active' ? m['access_plan.status_active']() : m['access_plan.status_inactive']());

function RoleChange({ diff, kind }: { diff: Extract<Diff, { kind: 'role' }>; kind: PlanKind }) {
  const { before, after } = diff.attributes;
  const named = (value: RoleAttributes): Array<[string, ReactNode]> => [
    [m['access_plan.attr_name'](), value.displayName],
    ...(value.description ? [[m['access_plan.attr_description'](), value.description] as [string, ReactNode]] : []),
  ];
  if (kind === 'role.create') {
    return <Box title={m['access_plan.role_create_heading']()}>{after && <Terms items={named(after)} />}</Box>;
  }
  if (kind === 'role.delete') {
    return (
      <Box title={m['access_plan.role_delete_heading']()}>
        {before && <Terms items={named(before)} />}
        <p className="text-muted-foreground text-sm">{m['access_plan.role_delete_note']()}</p>
      </Box>
    );
  }
  const changes: Array<[string, ReactNode]> = [];
  if (before && after) {
    const compare = (label: string, from: string, to: string) => {
      if (from !== to) changes.push([label, `${from} → ${to}`]);
    };
    compare(m['access_plan.attr_name'](), before.displayName, after.displayName);
    compare(m['access_plan.attr_description'](), attributeText(before.description), attributeText(after.description));
    compare(m['access_plan.attr_color'](), attributeText(before.color), attributeText(after.color));
    compare(m['access_plan.attr_order'](), attributeText(before.order), attributeText(after.order));
    compare(m['access_plan.attr_status'](), statusText(before.status), statusText(after.status));
  }
  return (
    <Box title={m['access_plan.role_update_heading']()}>
      <Terms items={changes} />
    </Box>
  );
}

function MembershipChange({ diff, view }: { diff: Extract<Diff, { kind: 'membership' }>; view: PlanView }) {
  const { before, after } = diff.roleIds;
  const changed = new Set([...before.filter((id) => !after.includes(id)), ...after.filter((id) => !before.includes(id))]);
  const separator = getLocale() === 'ja' ? '、' : ', ';
  const list = (ids: string[]): ReactNode =>
    ids.length === 0
      ? m['access_plan.none']()
      : ids.map((id, index) => (
          <span key={id}>
            {index > 0 && separator}
            {changed.has(id) ? <strong>{roleLabelOf(id, view)}</strong> : roleLabelOf(id, view)}
          </span>
        ));
  return (
    <Box title={m['access_plan.membership_heading']({ user: userWithHandle(diff.userId, view) })}>
      <Terms
        items={[
          [m['access_plan.membership_now'](), list(before)],
          [m['access_plan.membership_after'](), list(after)],
        ]}
      />
    </Box>
  );
}

function Change({ view, kind, done }: { view: PlanView; kind: PlanKind; done: boolean }) {
  const { diff } = view;
  if (diff.kind === 'page-policy') return <PageChange diff={diff} view={view} done={done} />;
  if (diff.kind === 'role') return <RoleChange diff={diff} kind={kind} />;
  return <MembershipChange diff={diff} view={view} />;
}

function Pages({ section }: { section: PagesSection }) {
  return (
    <Box title={section.heading}>
      {section.folders.map((folder) => {
        const count = pagesCount(folder.pages.length);
        return (
          <details key={folder.folder} open={folder.open} className="min-w-0 border-t first-of-type:border-t-0">
            <summary className="cursor-pointer py-3 text-sm font-medium">
              {folder.folder}
              <span className="text-muted-foreground ml-2 font-normal">{section.partial ? m['access_plan.pages_shown']({ pages: count }) : count}</span>
            </summary>
            <ul className="list-disc space-y-1 pb-2 pl-5 text-sm">
              {folder.pages.map((page) => (
                <li key={page.pageId}>
                  <Link href={pagePathToHref(page.path)} className="underline underline-offset-2">
                    {page.label}
                  </Link>
                </li>
              ))}
            </ul>
          </details>
        );
      })}
      {section.partial && <p className="text-muted-foreground text-sm">{m['access_plan.pages_cut']()}</p>}
      {section.hiddenCount > 0 && <p className="text-muted-foreground text-sm">{m['access_plan.pages_hidden']({ n: section.hiddenCount })}</p>}
      {section.retainedChildAnchorCount > 0 && (
        <p className="text-muted-foreground text-sm">
          {section.retainedChildAnchorCount === 1 ? m['access_plan.retained_one']() : m['access_plan.retained']({ n: section.retainedChildAnchorCount })}
        </p>
      )}
    </Box>
  );
}

const COUNT_LABELS: Record<keyof PlanView['impact']['counts'], () => string> = {
  usersLosingRead: () => m['access_plan.count_users_losing_read'](),
  usersGainingRead: () => m['access_plan.count_users_gaining_read'](),
  usersLosingManage: () => m['access_plan.count_users_losing_manage'](),
  policyUserPairsLosingRead: () => m['access_plan.count_policy_user_pairs_losing_read'](),
  policyUserPairsGainingRead: () => m['access_plan.count_policy_user_pairs_gaining_read'](),
  pageUserPairsLosingRead: () => m['access_plan.count_page_user_pairs_losing_read'](),
  pageUserPairsGainingRead: () => m['access_plan.count_page_user_pairs_gaining_read'](),
  governedPageCount: () => m['access_plan.count_governed_page_count'](),
  descendantPageCount: () => m['access_plan.count_descendant_page_count'](),
  trashPageCount: () => m['access_plan.count_trash_page_count'](),
  draftPageCount: () => m['access_plan.count_draft_page_count'](),
  retainedChildAnchorCount: () => m['access_plan.count_retained_child_anchor_count'](),
  affectedPolicyCount: () => m['access_plan.count_affected_policy_count'](),
};

function EvaluationDetails({
  plan,
  view,
  kind,
  actorIsProposer,
}: {
  plan: AccessChangePlan;
  view: PlanView | null;
  kind: PlanKind | null;
  actorIsProposer: boolean;
}) {
  const items: Array<[string, ReactNode]> = [];
  const notes: string[] = [];
  if (view) {
    const { impact, diff, risk } = view;
    for (const name of Object.keys(COUNT_LABELS) as (keyof typeof COUNT_LABELS)[]) {
      const value = impact.counts[name];
      if (value !== null && value !== 0) items.push([COUNT_LABELS[name](), value]);
    }
    if (kind === 'role.create' && diff.kind === 'role' && diff.attributes.after) {
      const { color, order } = diff.attributes.after;
      if (color) items.push([m['access_plan.attr_color'](), color]);
      items.push([m['access_plan.attr_order'](), order]);
    }
    items.push([m['access_plan.detail_evaluated_at'](), formatPlanTime(impact.evaluatedAt)]);
    if (impact.truncated) notes.push(m['access_plan.detail_truncated']());
    if (impact.unstable) notes.push(m['access_plan.detail_unstable']());
    // The evaluation counts the same readers before and after, so it does not tell who joined through a shared link.
    if (plan.state === 'proposed' && diff.kind === 'page-policy' && claimsRetire(diff, view.userNames))
      items.push([m['access_plan.detail_link_claims'](), m['access_plan.detail_link_claims_value']()]);
    if (diff.kind === 'page-policy' && risk.proposerLosesManage === null && !actorIsProposer)
      items.push([m['access_plan.detail_proposer_loses'](), m['access_plan.detail_private']()]);
  }
  items.push([m['access_plan.detail_proposal_id'](), plan.planId]);
  if (plan.restoreOfOperationId !== null) items.push([m['access_plan.detail_restore_id'](), plan.restoreOfOperationId]);
  const codes = [plan.execution?.failureCode, plan.execution?.operationFailureCode].filter(Boolean);
  if (codes.length > 0) items.push([m['access_plan.detail_failure_code'](), codes.join(' / ')]);
  return (
    <details className="text-muted-foreground min-w-0 border-t pt-2 text-sm">
      <summary className="cursor-pointer py-3">{m['access_plan.details_heading']()}</summary>
      {notes.map((note) => (
        <p key={note} className="mb-1">
          {note}
        </p>
      ))}
      <Terms items={items} />
    </details>
  );
}

/** A refusal whose words the conclusion card already says once the status is read again. */
const SAID_BY_CARD: Partial<Record<AccessChangePlan['state'], string>> = { stale: 'PLAN_STALE', expired: 'PLAN_EXPIRED', rejected: 'PLAN_REJECTED' };

function LastResultNotice({ result }: { result: LastResult }) {
  const op = opLabel(result.op);
  const outcome = result.outcome;
  if (outcome.kind === 'unknown') {
    return <p role="alert">{outcome.reason === 'transport' ? m['access_plan.unknown_transport']({ op }) : m['access_plan.unknown_schema']({ op })}</p>;
  }
  return (
    <div role="alert" className="space-y-1">
      <p>{m['access_plan.refused_heading']({ op })}</p>
      <p>{refusalText(outcome.code)}</p>
      {outcome.retryAt && <p>{m['access_plan.retry_at']({ at: formatPlanTime(outcome.retryAt) })}</p>}
    </div>
  );
}

/** The wall clock for the remaining time, and one status read when the deadline passes while the screen is open. */
function useExpiryClock(input: { binding: string; expiresAt: string | null; onExpire: () => void }): Date {
  const { binding, expiresAt } = input;
  const [now, setNow] = useState(() => new Date());
  const onExpire = useRef(input.onExpire);
  useEffect(() => {
    onExpire.current = input.onExpire;
  });
  useEffect(() => {
    if (expiresAt === null) return;
    const tick = () => setNow(new Date());
    tick();
    const interval = setInterval(tick, 60_000);
    const left = Date.parse(expiresAt) - Date.now();
    const timeout =
      left > 0
        ? setTimeout(() => {
            tick();
            onExpire.current();
          }, left)
        : null;
    return () => {
      clearInterval(interval);
      if (timeout !== null) clearTimeout(timeout);
    };
  }, [binding, expiresAt]);
  return now;
}

export function AccessChangePlanReview({ planId }: { planId: string }) {
  const { user } = useAuth();
  const actorId = user?.id ?? null;
  const runner = useAccessChangePlanRunner({ actorId, planId });
  const { status, review, reviewDisplay, heldSend, lastResult, linkClaimConfirmation } = runner;
  // The last warning asked, latched so the dialog keeps its wording while it closes.
  const [lastWarning, setLastWarning] = useState(linkClaimConfirmation);
  if (linkClaimConfirmation && linkClaimConfirmation !== lastWarning) setLastWarning(linkClaimConfirmation);
  const [busy, setBusy] = useState(false);
  const [ticked, setTicked] = useState<{ key: string; checked: boolean }>({ key: '', checked: false });

  // What an action answered can be off screen on a phone, and the button that had the focus may be gone.
  const noticeRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const approveRef = useRef<HTMLButtonElement>(null);
  /** The actor and plan whose action is waiting to be shown. */
  const announce = useRef<string | null>(null);
  const confirmed = useRef(false);
  const binding = `${actorId ?? ''}/${planId}`;

  const run = async (action: () => Promise<{ kind: string }>) => {
    setBusy(true);
    try {
      const outcome = await action();
      if (outcome.kind !== 'blocked') announce.current = binding;
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (announce.current === null || busy) return;
    const started = announce.current;
    announce.current = null;
    // After a switch of actor or plan the answer is not on this screen.
    if (started !== binding || linkClaimConfirmation) return;
    const settledCard = status.data?.kind === 'plan' && status.data.plan.state !== 'proposed' ? cardRef.current : null;
    // The pressed button may be gone, as after a successful check.
    const lostFocus = document.activeElement === null || document.activeElement === document.body;
    const target = noticeRef.current?.firstElementChild ? noticeRef.current : (settledCard ?? (lostFocus ? cardRef.current : null));
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'center' });
  });

  const data = status.data;
  const plan = data?.kind === 'plan' ? data.plan : null;
  const now = useExpiryClock({
    binding,
    expiresAt: plan?.state === 'proposed' ? plan.expiresAt : null,
    onExpire: () => void status.refetch(),
  });

  // The count of an approval that is still running; only its approver can read it.
  const operationId = plan?.state === 'executing' ? (plan.execution?.operationId ?? null) : null;
  const { data: progress } = usePageAccessOperationProgress(operationId);
  const ended = !!progress && isEndedPageAccessProgress(progress);
  const { refetch } = status;
  useEffect(() => {
    if (ended) void refetch();
  }, [ended, refetch]);

  // The tick belongs to what is on the screen: a re-taken review that says the same keeps it, any other clears it.
  const ackKey = review ? `${actorId}\u0000${planId}\u0000${review.fingerprint}` : '';
  // Content that may no longer be read takes the tick with it, even if the same review is taken again later.
  const contentHidden = data !== undefined && (plan === null || plan.details === null);
  if (ticked.key !== '' && (contentHidden || (ackKey !== '' && ticked.key !== ackKey))) setTicked({ key: '', checked: false });

  const reload = (
    <Button type="button" variant="outline" className={BUTTON_CLASS} onClick={() => void status.refetch()}>
      {m['access_plan.reload']()}
    </Button>
  );

  if (actorId === null || data === undefined) {
    if (status.isError) {
      return (
        <main className="@container w-full space-y-3 p-4" aria-label={m['access_plan.title']()}>
          <p role="alert">{m['access_plan.read_failed']()}</p>
          {reload}
        </main>
      );
    }
    return <p className="p-4">{m['access_plan.loading']()}</p>;
  }

  if (data.kind === 'denied' || plan === null) {
    return (
      <main className="@container w-full space-y-3 p-4" aria-label={m['access_plan.title']()}>
        <p role="alert">{m['access_plan.denied']()}</p>
        {reload}
      </main>
    );
  }

  const details = plan.details;
  const caps = plan.capabilities;
  const proposed = plan.state === 'proposed';
  const kind = details?.command.kind ?? null;
  const view: PlanView | null = details === null ? null : ((proposed ? reviewDisplay : null) ?? details);
  const actorIsProposer = plan.proposerId === actorId;
  const warningCopy = lastWarning
    ? linkClaimRetirementCopy({
        count: lastWarning.linkClaimantCount,
        linkShareRevoked: lastWarning.linkShareRevoked,
        stillReadable: view?.diff.kind === 'page-policy' && everyoneReads(view.diff, view.everyoneRoleId),
      })
    : null;
  const subject = view && kind ? planSubject(kind, view) : null;
  const conclusion = planConclusion({ plan, kind, view, actorIsProposer, now });
  const section = view && kind ? pagesSection(view, kind) : null;

  const checked = ackKey !== '' && ticked.key === ackKey && ticked.checked;
  const sentence = review && view ? acknowledgementSentence(review.requiredAcknowledgements, { view, actorIsProposer }) : null;

  const showApprove = proposed && caps.canReview && review !== null && reviewDisplay !== null;
  const approvable = showApprove && reviewDisplay.approvable && reviewDisplay.hasChanges && (sentence === null || checked);
  const showRecheck = proposed && caps.canReview && details !== null && review === null && !runner.reviewing && runner.autoReviewStarted;
  const showReject = proposed && caps.canReject;
  const running = progress && !isEndedPageAccessProgress(progress) ? progress : null;
  // A retry has nothing to do while the change runs; a plan waiting for its impact to be evaluated keeps it.
  const stillRunning = running?.state === 'running' && plan.execution?.pendingReason === 'in-progress';
  const showResume = plan.state === 'executing' && caps.canResume && !stillRunning;
  const showResend = heldSend !== null;
  const repeatsCard = lastResult?.outcome.kind === 'refused' && SAID_BY_CARD[plan.state] === lastResult.outcome.code;
  const noticeResult = !linkClaimConfirmation && !repeatsCard ? lastResult : null;

  const approve = async () => {
    const outcome = await runner.approve();
    if (outcome.kind === 'changed') setTicked({ key: '', checked: false });
    return outcome;
  };

  return (
    <main className="@container mx-auto w-full min-w-0 max-w-3xl space-y-4 p-4 [overflow-wrap:anywhere]" aria-label={m['access_plan.title']()}>
      <header className="min-w-0 space-y-1">
        <p className="text-muted-foreground text-sm">{m['access_plan.title']()}</p>
        <h1 className="text-2xl font-semibold">{planTitle(subject)}</h1>
        {plan.restoreOfOperationId !== null && <p className="text-sm">{m['access_plan.restores_earlier']()}</p>}
        <p className="text-muted-foreground flex flex-wrap gap-x-4 text-sm">
          <span>{proposerLabel(plan.proposerId, actorId, view?.userNames)}</span>
          <span>{formatPlanTime(plan.createdAt, now)}</span>
          {proposed && <span className="font-medium text-amber-800 dark:text-amber-300">{formatExpiry(plan.expiresAt, now)}</span>}
        </p>
      </header>

      {status.isError && <p role="alert">{m['access_plan.transient_read_failed']()}</p>}
      <div ref={noticeRef} tabIndex={-1} className="space-y-4 empty:hidden">
        {noticeResult && <LastResultNotice result={noticeResult} />}
        {runner.changed && <p role="alert">{m['access_plan.changed_notice']()}</p>}
      </div>

      <ConclusionCard ref={cardRef} conclusion={conclusion} />
      {running && running.done !== null && (
        <p className="text-muted-foreground text-sm" aria-live="polite" data-testid="access-plan-progress">
          {pageAccessProgressText(running)}
        </p>
      )}
      {runner.reviewing && (
        <p className="text-muted-foreground text-sm" aria-live="polite">
          {m['access_plan.checking']()}
        </p>
      )}

      {view === null || kind === null ? (
        // Only the approver is answered a progress: the change they approved hides its own target while it runs.
        operationId !== null && progress !== null ? (
          progress && <p className="text-muted-foreground text-sm">{m['access_plan.content_after_execution']()}</p>
        ) : (
          <p className="text-muted-foreground text-sm">{m['access_plan.minimal_status']()}</p>
        )
      ) : (
        <>
          <Change view={view} kind={kind} done={plan.state === 'completed'} />
          {section && <Pages section={section} />}
        </>
      )}

      {showApprove && sentence !== null && (
        <label className="flex min-h-11 items-start gap-3 text-base font-medium">
          <input
            type="checkbox"
            className="mt-1 size-5 shrink-0"
            checked={checked}
            disabled={busy}
            onChange={() => setTicked({ key: ackKey, checked: !checked })}
          />
          <span className="min-w-0">{sentence}</span>
        </label>
      )}

      <div className="flex flex-wrap gap-2">
        {/* The first place is taken from the start, so nothing moves under a finger aimed at Reject when the check ends. */}
        {showRecheck ? (
          <Button key="recheck" type="button" className={BUTTON_CLASS} disabled={busy} onClick={() => void run(runner.requestReview)}>
            {m['access_plan.recheck_button']()}
          </Button>
        ) : (
          proposed &&
          caps.canReview &&
          details !== null && (
            <Button key="approve" ref={approveRef} type="button" className={BUTTON_CLASS} disabled={busy || !approvable} onClick={() => void run(approve)}>
              {m['access_plan.approve_button']()}
            </Button>
          )
        )}
        {showReject && (
          <Button type="button" variant="outline" className={BUTTON_CLASS} disabled={busy} onClick={() => void run(runner.reject)}>
            {m['access_plan.reject_button']()}
          </Button>
        )}
        {showResume && (
          <Button type="button" className={BUTTON_CLASS} disabled={busy} onClick={() => void run(runner.resume)}>
            {m['access_plan.resume_button']()}
          </Button>
        )}
        {showResend && (
          <Button type="button" variant="outline" className={BUTTON_CLASS} disabled={busy} onClick={() => void run(runner.resend)}>
            {m['access_plan.resend_button']()}
          </Button>
        )}
        {plan.state === 'executing' && reload}
      </div>
      {busy && (
        <p className="text-muted-foreground text-sm" aria-live="polite">
          {m['access_plan.busy']()}
        </p>
      )}

      <EvaluationDetails plan={plan} view={view} kind={kind} actorIsProposer={actorIsProposer} />

      <AlertDialog open={linkClaimConfirmation !== null} onOpenChange={(next) => !next && runner.dismissLinkClaimConfirmation()}>
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            // The button that opened this lost the focus while it was busy, so there is nothing to give it back to.
            event.preventDefault();
            if (!confirmed.current) (approveRef.current && !approveRef.current.disabled ? approveRef.current : cardRef.current)?.focus();
            confirmed.current = false;
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{warningCopy?.title}</AlertDialogTitle>
            <AlertDialogDescription className="whitespace-pre-line">{warningCopy?.body}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-11">{m['common.cancel']()}</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              className="h-11"
              disabled={busy || !linkClaimConfirmation}
              onClick={() => {
                if (!linkClaimConfirmation) return;
                confirmed.current = true;
                void run(() => runner.confirmLinkClaims(linkClaimConfirmation.digest));
              }}
            >
              {m['access_plan.approve_button']()}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
