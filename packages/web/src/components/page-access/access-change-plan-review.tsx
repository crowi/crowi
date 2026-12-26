'use client';

import type { AccessChangeAcknowledgement, AccessChangeBlocker, AccessChangePlan, AccessChangePlanDetails, PrincipalNames } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { type ReactNode, useState } from 'react';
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
import { linkClaimRetirementCopy } from '@/lib/link-claim-retirement-copy';
import { levelLabel, principalTypeLabel } from '@/lib/page-access-labels';
import { displayUserName, isDeletedDisplayUser } from '@/lib/page-display-user';
import { type LastResult, type ReviewDisplay, useAccessChangePlanRunner } from '@/lib/use-access-change-plans';
import { useAuth } from '@/lib/use-auth';

/**
 * The review screen of a permission-change plan. Every button is shown from the plan's `capabilities`; the only
 * thing kept on this side is the review the user asked for and the confirmations ticked for it, and both are
 * dropped whenever the actor, the plan or the review changes.
 */

type Names = PrincipalNames;
type View = Pick<AccessChangePlanDetails, 'diff' | 'impact' | 'risk' | 'everyoneRoleId' | 'roleNames' | 'userNames'>;
type Diff = View['diff'];
type Impact = View['impact'];
type Risk = View['risk'];

const ACK_LABELS: Record<AccessChangeAcknowledgement, () => string> = {
  'scope-expands': () => m['access_plan.ack_scope_expands'](),
  'scope-contracts': () => m['access_plan.ack_scope_contracts'](),
  'approver-loses-manage': () => m['access_plan.ack_approver_loses_manage'](),
  'proposer-loses-manage': () => m['access_plan.ack_proposer_loses_manage'](),
  'inheritance-changes': () => m['access_plan.ack_inheritance_changes'](),
};

const KIND_LABELS: Record<string, () => string> = {
  'page-policy.replace': () => m['access_plan.kind_page_policy_replace'](),
  'page-policy.inherit': () => m['access_plan.kind_page_policy_inherit'](),
  'role.create': () => m['access_plan.kind_role_create'](),
  'role.update': () => m['access_plan.kind_role_update'](),
  'role.delete': () => m['access_plan.kind_role_delete'](),
  'membership.add': () => m['access_plan.kind_membership_add'](),
  'membership.remove': () => m['access_plan.kind_membership_remove'](),
};
const kindLabel = (kind: string): string => KIND_LABELS[kind]?.() ?? kind;

const STATE_LABELS: Record<AccessChangePlan['state'], () => string> = {
  proposed: () => m['access_plan.state_proposed'](),
  executing: () => m['access_plan.state_executing'](),
  completed: () => m['access_plan.state_completed'](),
  failed: () => m['access_plan.state_failed'](),
  stale: () => m['access_plan.state_stale'](),
  expired: () => m['access_plan.state_expired'](),
  rejected: () => m['access_plan.state_rejected'](),
};

const COUNT_LABELS: Record<keyof Impact['counts'], (n: number) => string> = {
  usersLosingRead: (n) => m['access_plan.count_users_losing_read']({ n }),
  usersGainingRead: (n) => m['access_plan.count_users_gaining_read']({ n }),
  usersLosingManage: (n) => m['access_plan.count_users_losing_manage']({ n }),
  policyUserPairsLosingRead: (n) => m['access_plan.count_policy_user_pairs_losing_read']({ n }),
  policyUserPairsGainingRead: (n) => m['access_plan.count_policy_user_pairs_gaining_read']({ n }),
  pageUserPairsLosingRead: (n) => m['access_plan.count_page_user_pairs_losing_read']({ n }),
  pageUserPairsGainingRead: (n) => m['access_plan.count_page_user_pairs_gaining_read']({ n }),
  governedPageCount: (n) => m['access_plan.count_governed_page_count']({ n }),
  descendantPageCount: (n) => m['access_plan.count_descendant_page_count']({ n }),
  trashPageCount: (n) => m['access_plan.count_trash_page_count']({ n }),
  draftPageCount: (n) => m['access_plan.count_draft_page_count']({ n }),
  retainedChildAnchorCount: (n) => m['access_plan.count_retained_child_anchor_count']({ n }),
  affectedPolicyCount: (n) => m['access_plan.count_affected_policy_count']({ n }),
};

const OP_LABELS: Record<LastResult['op'], () => string> = {
  review: () => m['access_plan.op_review'](),
  approve: () => m['access_plan.op_approve'](),
  resume: () => m['access_plan.op_resume'](),
  reject: () => m['access_plan.op_reject'](),
};

const roleLabel = (id: string, names: Names): string => {
  if (id === names.everyoneRoleId) return m['access_plan.everyone']();
  const name = names.roleNames[id];
  return name === undefined ? m['access_plan.no_name']({ id }) : name;
};

const userLabel = (id: string, names: Names): string => {
  const user = names.userNames[id];
  if (user && isDeletedDisplayUser(user)) return displayUserName(user);
  return user ? `${displayUserName(user)} (@${user.username})` : m['access_plan.no_name']({ id });
};

const principalText = (binding: { principalType: string; principalId: string }, names: Names): string => {
  if (binding.principalType === 'user') return `${principalTypeLabel('user')} ${userLabel(binding.principalId, names)}`;
  if (binding.principalType === 'linkClaimant') return principalTypeLabel('linkClaimant');
  return `${principalTypeLabel('role')} ${roleLabel(binding.principalId, names)}`;
};

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1">
      <h3 className="text-sm font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function BindingList({ title, bindings, names }: { title: string; bindings: Extract<Diff, { kind: 'page-policy' }>['bindings']['before']; names: Names }) {
  return (
    <Section title={title}>
      {bindings.length === 0 ? (
        <p className="text-muted-foreground text-sm">{m['access_plan.bindings_none']()}</p>
      ) : (
        <ul className="list-disc pl-5 text-sm">
          {bindings.map((binding) => (
            <li key={`${binding.principalType}:${binding.principalId}`}>
              {m['access_plan.binding_line']({ principal: principalText(binding, names), level: levelLabel(binding.level) })}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

const sourceText = (source: { kind: 'root' | 'page'; path: string | null } | null): string => {
  if (source === null) return m['access_plan.inherited_none']();
  if (source.kind === 'root') return m['access_plan.inherited_root']();
  return source.path ?? m['access_plan.private']();
};

export function AccessChangeDiffView({ diff, names }: { diff: Diff; names: Names }) {
  if (diff.kind === 'page-policy') {
    const stateText = (state: 'inherited' | 'explicit') => (state === 'inherited' ? m['access_plan.policy_inherited']() : m['access_plan.policy_explicit']());
    return (
      <div className="space-y-3">
        <p className="text-sm">{m['access_plan.policy_state']({ before: stateText(diff.policyState.before), after: stateText(diff.policyState.after) })}</p>
        <BindingList title={m['access_plan.bindings_before']()} bindings={diff.bindings.before} names={names} />
        <BindingList title={m['access_plan.bindings_after']()} bindings={diff.bindings.after} names={names} />
        <p className="text-sm">{m['access_plan.inherited_source_before']({ source: sourceText(diff.inheritedSource.before) })}</p>
        <p className="text-sm">{m['access_plan.inherited_source_after']({ source: sourceText(diff.inheritedSource.after) })}</p>
        {diff.linkShare.change !== 'unchanged' && diff.linkShare.explanation !== null && (
          <p className="text-sm">{m['access_plan.link_share']({ explanation: diff.linkShare.explanation })}</p>
        )}
        {diff.policyState.after === 'inherited' && <p className="text-muted-foreground text-sm">{m['access_plan.inherit_note']()}</p>}
      </div>
    );
  }
  if (diff.kind === 'role') {
    const attributes = (value: Extract<Diff, { kind: 'role' }>['attributes']['before']) =>
      value === null
        ? m['access_plan.bindings_none']()
        : m['access_plan.role_attributes']({
            name: value.displayName,
            description: value.description ?? '',
            color: value.color ?? '',
            order: value.order,
            status: value.status === 'active' ? m['access_plan.role_status_active']() : m['access_plan.role_status_inactive'](),
          });
    return (
      <div className="space-y-3">
        <Section title={m['access_plan.role_attributes_before']()}>
          <p className="text-sm">{attributes(diff.attributes.before)}</p>
        </Section>
        <Section title={m['access_plan.role_attributes_after']()}>
          <p className="text-sm">{attributes(diff.attributes.after)}</p>
        </Section>
      </div>
    );
  }
  const roles = (ids: string[]) => (ids.length === 0 ? m['access_plan.bindings_none']() : ids.map((id) => roleLabel(id, names)).join(', '));
  return (
    <div className="space-y-3">
      <Section title={m['access_plan.membership_roles_before']()}>
        <p className="text-sm">{roles(diff.roleIds.before)}</p>
      </Section>
      <Section title={m['access_plan.membership_roles_after']()}>
        <p className="text-sm">{roles(diff.roleIds.after)}</p>
      </Section>
    </div>
  );
}

const lossText = (value: boolean | null): string => {
  if (value === null) return m['access_plan.private']();
  return value ? m['access_plan.yes']() : m['access_plan.no']();
};

function RiskView({ risk }: { risk: Risk }) {
  return (
    <Section title={m['access_plan.risk_heading']()}>
      <ul className="list-disc pl-5 text-sm">
        {risk.expands && <li>{m['access_plan.risk_expands']()}</li>}
        {risk.contracts && <li>{m['access_plan.risk_contracts']()}</li>}
        {risk.changesInheritance && <li>{m['access_plan.risk_inheritance']()}</li>}
        <li>{m['access_plan.risk_proposer_loses_manage']({ value: lossText(risk.proposerLosesManage) })}</li>
        <li>{m['access_plan.risk_approver_loses_manage']({ value: lossText(risk.approverLosesManage) })}</li>
      </ul>
    </Section>
  );
}

/**
 * `linkClaimRetirementExcluded` marks a change of what a Page follows: the evaluation counts the same readers before and
 * after, so it does not tell that people who joined through a shared link are removed when the Pages move.
 */
export function AccessChangeImpactSummary({ impact, linkClaimRetirementExcluded = false }: { impact: Impact; linkClaimRetirementExcluded?: boolean }) {
  const counts = (Object.keys(COUNT_LABELS) as (keyof Impact['counts'])[]).flatMap((name) => {
    const value = impact.counts[name];
    return value === null ? [] : [COUNT_LABELS[name](value)];
  });
  return (
    <Section title={m['access_plan.impact_heading']()}>
      <p className="text-sm">{m['access_plan.impact_evaluated_at']({ at: impact.evaluatedAt })}</p>
      <p className="text-sm">{impact.complete ? m['access_plan.impact_complete']() : m['access_plan.impact_incomplete']()}</p>
      {impact.truncated && <p className="text-sm">{m['access_plan.impact_truncated']()}</p>}
      {impact.unstable && <p className="text-sm">{m['access_plan.impact_unstable']()}</p>}
      {linkClaimRetirementExcluded && <p className="text-sm">{m['access_plan.impact_excludes_link_claim_retirement']()}</p>}
      {impact.countsVisibility === 'admin-only' && impact.counts.usersLosingRead === null ? (
        <p className="text-muted-foreground text-sm">{m['access_plan.counts_hidden']()}</p>
      ) : (
        counts.length > 0 && (
          <ul className="list-disc pl-5 text-sm">
            {counts.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )
      )}
      {(impact.pages.length > 0 || impact.hiddenCount > 0 || impact.displayTruncated) && (
        <div className="space-y-1">
          <h4 className="text-sm font-medium">{m['access_plan.pages_heading']()}</h4>
          <ul className="list-disc pl-5 text-sm">
            {impact.pages.map((page) => (
              <li key={page.pageId}>{page.path}</li>
            ))}
          </ul>
          {impact.displayTruncated && <p className="text-sm">{m['access_plan.pages_display_truncated']()}</p>}
          {impact.hiddenCount > 0 && <p className="text-sm">{m['access_plan.pages_hidden']({ n: impact.hiddenCount })}</p>}
        </div>
      )}
    </Section>
  );
}

function blockerText(blocker: AccessChangeBlocker): string {
  if ('code' in blocker) {
    if (blocker.code === 'NO_ACTIONABLE_MANAGER') return m['access_plan.blocker_no_actionable_manager']({ reason: blocker.reason });
    if (blocker.code === 'IMPACT_INCOMPLETE') return m['access_plan.blocker_impact_incomplete']({ limit: blocker.limit });
    if (blocker.code === 'ROLE_OWNED') return m['access_plan.blocker_role_owned']({ provider: blocker.provider });
    if (blocker.code === 'ROLE_OWNERSHIP_CONFLICT') return m['access_plan.blocker_role_ownership_conflict']({ providers: blocker.providers.join(', ') });
    return m['access_plan.blocker_no_changes']();
  }
  return m['access_plan.blocker_restore']({ reason: blocker.reason });
}

export function AccessChangeAcknowledgements({
  required,
  selected,
  onToggle,
}: {
  required: AccessChangeAcknowledgement[];
  selected: ReadonlySet<AccessChangeAcknowledgement>;
  onToggle: (id: AccessChangeAcknowledgement) => void;
}) {
  if (required.length === 0) return null;
  return (
    <fieldset className="space-y-1">
      <legend className="text-sm font-semibold">{m['access_plan.ack_heading']()}</legend>
      {required.map((id) => (
        <label key={id} className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={selected.has(id)} onChange={() => onToggle(id)} />
          {ACK_LABELS[id]()}
        </label>
      ))}
    </fieldset>
  );
}

const repropose = (details: AccessChangePlanDetails | null): ReactNode => (
  <>
    <p>{m['access_plan.guide_repropose']()}</p>
    {details && <p>{m['access_plan.guide_repropose_command']({ kind: kindLabel(details.command.kind) })}</p>}
  </>
);

function failedGuide(plan: AccessChangePlan): ReactNode {
  const execution = plan.execution;
  const code = execution?.failureCode ?? null;
  const reason = code === null ? m['access_plan.failed_unknown']() : FAILED_REASONS[code]();
  return (
    <>
      <p>
        {m['access_plan.failed_reason']({ reason })}
        {execution?.operationFailureCode ? ` ${m['access_plan.failed_operation_code']({ code: execution.operationFailureCode })}` : ''}
      </p>
      {code === 'command-rejected' && <p>{m['access_plan.guide_command_rejected']()}</p>}
      {code === 'no-actionable-manager' && <p>{m['access_plan.guide_no_actionable_manager']()}</p>}
      {code === 'approver-loses-manage' && <p>{m['access_plan.guide_approver_loses_manage']()}</p>}
      {code === 'recovery-closed' && <p>{m['access_plan.guide_recovery_closed']()}</p>}
      {code === null && <p>{m['access_plan.guide_failure_unknown']()}</p>}
      {(code === 'plan-stale' || code === 'authorization-lost' || code === 'evaluation-unavailable') && repropose(plan.details)}
    </>
  );
}

const FAILED_REASONS: Record<NonNullable<NonNullable<AccessChangePlan['execution']>['failureCode']>, () => string> = {
  'plan-stale': () => m['access_plan.failed_plan_stale'](),
  'authorization-lost': () => m['access_plan.failed_authorization_lost'](),
  'no-actionable-manager': () => m['access_plan.failed_no_actionable_manager'](),
  'approver-loses-manage': () => m['access_plan.failed_approver_loses_manage'](),
  'evaluation-unavailable': () => m['access_plan.failed_evaluation_unavailable'](),
  'command-rejected': () => m['access_plan.failed_command_rejected'](),
  'recovery-closed': () => m['access_plan.failed_recovery_closed'](),
};

export function AccessChangeStatusPanel({ plan, truncated }: { plan: AccessChangePlan; truncated: boolean }) {
  const execution = plan.execution;
  let body: ReactNode = null;
  if (plan.state === 'executing') {
    const retryAt = execution?.retryAt ?? '';
    if (execution?.pendingReason === 'recovery-required') body = <p>{m['access_plan.executing_recovery_required']()}</p>;
    else if (execution?.pendingReason === 'evaluation-unavailable') body = <p>{m['access_plan.executing_evaluation_unavailable']({ retryAt })}</p>;
    else body = <p>{m['access_plan.executing_in_progress']({ retryAt })}</p>;
  } else if (plan.state === 'completed') {
    body = <p>{execution?.outcome === 'applied-then-superseded' ? m['access_plan.completed_superseded']() : m['access_plan.completed_applied']()}</p>;
  } else if (plan.state === 'failed') {
    body = failedGuide(plan);
  } else if (plan.state === 'stale') {
    const reason = plan.staleReason;
    body = (
      <>
        <p>{reason === null ? m['access_plan.stale_unknown']() : STALE_TEXT[reason]()}</p>
        {reason === 'evidence-changed' && repropose(plan.details)}
      </>
    );
  } else if (plan.state === 'expired') {
    body = (
      <>
        <p>{m['access_plan.expired_note']()}</p>
        {repropose(plan.details)}
      </>
    );
  } else if (plan.state === 'rejected') {
    body = <p>{m['access_plan.rejected_note']()}</p>;
  }
  return (
    <div className="space-y-1 text-sm" data-testid="access-plan-status">
      <p className="font-semibold">{STATE_LABELS[plan.state]()}</p>
      {body}
      {truncated && <p>{m['access_plan.truncated_guidance']()}</p>}
    </div>
  );
}

const STALE_TEXT: Record<NonNullable<AccessChangePlan['staleReason']>, () => string> = {
  'no-actionable-manager': () => m['access_plan.stale_no_actionable_manager'](),
  'evidence-changed': () => m['access_plan.stale_evidence_changed'](),
  'restore-source-conflict': () => m['access_plan.stale_restore_source_conflict'](),
};

function LastResultNotice({ result }: { result: LastResult }) {
  const op = OP_LABELS[result.op]();
  const outcome = result.outcome;
  if (outcome.kind === 'unknown') {
    return <p role="alert">{outcome.reason === 'transport' ? m['access_plan.unknown_transport']({ op }) : m['access_plan.unknown_schema']({ op })}</p>;
  }
  return (
    <div role="alert" className="space-y-1">
      <p>{m['access_plan.refused_heading']({ op, code: outcome.code })}</p>
      {outcome.retryAt && <p>{m['access_plan.retry_at']({ at: outcome.retryAt })}</p>}
      {outcome.code === 'IMPACT_INCOMPLETE' && <p>{m['access_plan.guide_impact_incomplete']()}</p>}
      {(outcome.code === 'REVIEW_STALE' || outcome.code === 'PLAN_STALE') && <p>{m['access_plan.guide_review_again']()}</p>}
    </div>
  );
}

export function AccessChangePlanReview({ planId }: { planId: string }) {
  const { user } = useAuth();
  const actorId = user?.id ?? null;
  const runner = useAccessChangePlanRunner({ actorId, planId });
  const { status, review, reviewDisplay, heldSend, lastResult, linkClaimConfirmation } = runner;
  // The last warning asked, latched so the dialog keeps its wording while it closes.
  const [lastWarning, setLastWarning] = useState(linkClaimConfirmation);
  if (linkClaimConfirmation && linkClaimConfirmation !== lastWarning) setLastWarning(linkClaimConfirmation);
  const warningCopy = lastWarning ? linkClaimRetirementCopy({ count: lastWarning.linkClaimantCount, linkShareRevoked: lastWarning.linkShareRevoked }) : null;
  const [busy, setBusy] = useState(false);
  const [ticked, setTicked] = useState<{ key: string; ids: AccessChangeAcknowledgement[] }>({ key: '', ids: [] });

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };

  const data = status.data;
  const reload = (
    <Button type="button" variant="outline" size="sm" onClick={() => void status.refetch()}>
      {m['access_plan.reload']()}
    </Button>
  );

  if (actorId === null || data === undefined) {
    if (status.isError) {
      return (
        <main className="space-y-3 p-4" aria-label={m['access_plan.title']()}>
          <p role="alert">{m['access_plan.read_failed']()}</p>
          {reload}
        </main>
      );
    }
    return <p className="p-4">{m['access_plan.loading']()}</p>;
  }

  if (data.kind === 'denied') {
    return (
      <main className="space-y-3 p-4" aria-label={m['access_plan.title']()}>
        <p role="alert">{m['access_plan.denied']()}</p>
        {reload}
      </main>
    );
  }

  const plan = data.plan;
  const details = plan.details;
  const caps = plan.capabilities;
  const view: View | ReviewDisplay | null = reviewDisplay ?? details;
  const names: Names | null = view ? { everyoneRoleId: view.everyoneRoleId, roleNames: view.roleNames, userNames: view.userNames } : null;

  const ackKey = review ? `${actorId}\u0000${planId}\u0000${review.reviewId}` : '';
  const selected = new Set(ticked.key === ackKey ? ticked.ids : []);
  const toggle = (id: AccessChangeAcknowledgement) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setTicked({ key: ackKey, ids: [...next] });
  };

  const showApprove = plan.state === 'proposed' && caps.canApprove && review !== null;
  const allTicked = review !== null && review.requiredAcknowledgements.every((id) => selected.has(id));
  const approvable = showApprove && allTicked && details?.approvable === true && details.hasChanges === true;
  const showReview = plan.state === 'proposed' && caps.canReview && !showApprove;
  const showReject = plan.state === 'proposed' && caps.canReject;
  const showResume = plan.state === 'executing' && caps.canResume;
  const showResend = heldSend !== null;

  const target = (() => {
    if (!view) return null;
    const diff = view.diff;
    if (diff.kind === 'page-policy')
      return diff.path !== null ? m['access_plan.target_page']({ path: diff.path }) : m['access_plan.target_page_private']({ id: diff.pageId });
    if (diff.kind === 'role') return m['access_plan.target_role']({ name: names ? roleLabel(diff.roleId, names) : diff.roleId, id: diff.roleId });
    return [
      m['access_plan.target_user']({ name: names ? userLabel(diff.userId, names) : diff.userId, id: diff.userId }),
      m['access_plan.target_role']({ name: names ? roleLabel(diff.roleId, names) : diff.roleId, id: diff.roleId }),
    ].join(' / ');
  })();

  return (
    <main className="mx-auto max-w-3xl space-y-4 p-4" aria-label={m['access_plan.title']()}>
      <h1 className="text-xl font-semibold">{m['access_plan.title']()}</h1>
      <div className="space-y-0.5 text-sm">
        <p>{m['access_plan.plan_id']({ id: plan.planId })}</p>
        <p>{plan.proposerId === actorId ? m['access_plan.proposer_you']({ id: plan.proposerId }) : m['access_plan.proposer']({ id: plan.proposerId })}</p>
        <p>{m['access_plan.created_at']({ at: plan.createdAt })}</p>
        <p>{m['access_plan.expires_at']({ at: plan.expiresAt })}</p>
        {plan.restoreOfOperationId !== null && <p>{m['access_plan.restore_of']({ id: plan.restoreOfOperationId })}</p>}
      </div>

      {status.isError && <p role="alert">{m['access_plan.transient_read_failed']()}</p>}
      {lastResult && !linkClaimConfirmation && <LastResultNotice result={lastResult} />}

      <AccessChangeStatusPanel plan={plan} truncated={(view?.impact.truncated ?? false) && plan.state !== 'completed'} />

      {view === null || names === null ? (
        <p className="text-muted-foreground text-sm">{m['access_plan.minimal_status']()}</p>
      ) : (
        <div className="space-y-4">
          {details && <p className="text-sm">{m['access_plan.command_kind']({ kind: kindLabel(details.command.kind) })}</p>}
          {target && <p className="text-sm">{target}</p>}
          <AccessChangeDiffView diff={view.diff} names={names} />
          <RiskView risk={view.risk} />
          <AccessChangeImpactSummary
            impact={view.impact}
            linkClaimRetirementExcluded={view.diff.kind === 'page-policy' && view.diff.policyState.before !== view.diff.policyState.after}
          />
          {plan.state === 'proposed' && details && !details.hasChanges && <p className="text-sm font-medium">{m['access_plan.no_changes']()}</p>}
          {plan.state === 'proposed' && details && !details.approvable && details.hasChanges && (
            <div className="space-y-1 text-sm">
              <p>{m['access_plan.not_approvable']()}</p>
              <ul className="list-disc pl-5">
                {details.impact.blockers.map((blocker, index) => (
                  <li key={index}>{blockerText(blocker)}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {showReview && <p className="text-muted-foreground text-sm">{m['access_plan.review_hint']()}</p>}
      {showApprove && review && <AccessChangeAcknowledgements required={review.requiredAcknowledgements} selected={selected} onToggle={toggle} />}

      <div className="flex flex-wrap gap-2">
        {showReview && (
          <Button type="button" disabled={busy} onClick={() => void run(runner.requestReview)}>
            {m['access_plan.review_button']()}
          </Button>
        )}
        {showApprove && (
          <Button type="button" disabled={busy || !approvable} onClick={() => void run(() => runner.approve([...selected]))}>
            {m['access_plan.approve_button']()}
          </Button>
        )}
        {showReject && (
          <Button type="button" variant="outline" disabled={busy} onClick={() => void run(runner.reject)}>
            {m['access_plan.reject_button']()}
          </Button>
        )}
        {showResume && (
          <Button type="button" disabled={busy} onClick={() => void run(runner.resume)}>
            {m['access_plan.resume_button']()}
          </Button>
        )}
        {showResend && (
          <Button type="button" variant="outline" disabled={busy} onClick={() => void run(runner.resend)}>
            {m['access_plan.resend_button']()}
          </Button>
        )}
        {plan.state === 'executing' && reload}
      </div>
      {busy && <p className="text-muted-foreground text-sm">{m['access_plan.busy']()}</p>}

      <AlertDialog open={linkClaimConfirmation !== null} onOpenChange={(next) => !next && runner.dismissLinkClaimConfirmation()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{warningCopy?.title}</AlertDialogTitle>
            <AlertDialogDescription className="whitespace-pre-line">{warningCopy?.body}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{m['common.cancel']()}</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={busy || !linkClaimConfirmation}
              onClick={() => linkClaimConfirmation && void run(() => runner.approve([...selected], linkClaimConfirmation.digest))}
            >
              {m['access_plan.approve_button']()}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
