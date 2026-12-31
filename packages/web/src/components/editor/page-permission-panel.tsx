'use client';

import {
  LinkClaimRetirementConfirmationSchema,
  type PageAccessAffectedGroup,
  PageAccessDestructiveReason,
  type PageAccessInheritedFrom,
  type PageAccessInheritedPolicy,
  type PageAccessInheritedSource,
  type PageAccessPolicy,
  type PrincipalNames,
} from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Plus } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  DiscardLink,
  EveryoneLevelField,
  FixedCell,
  levelOptions,
  OptionSelect,
  principalTypeOptions,
  RemoveColumnSpacer,
  RemoveRowButton,
  RoleSelect,
} from '@/components/page-access/binding-row-parts';
import { Alert, AlertDescription } from '@/components/ui/alert';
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
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { type ResolvedUser, UserPicker, useKnownUsers } from '@/components/user-picker';
import { linkClaimRetirementCopy } from '@/lib/link-claim-retirement-copy';
import { type BindingRow, withEveryoneFirst } from '@/lib/page-access-bindings';
import { adminRoleOptionName, levelLabel, levelsFor, principalLabel } from '@/lib/page-access-labels';
import type { HeldPageAccessOperation, PageAccessOutcome, PageAccessRequest } from '@/lib/page-access-operation-store';
import { pageDisplayName, pageDisplayParent, pagePathToHref, userHomeNameOf } from '@/lib/page-path';
import { ADMIN_ROLE_LIST_LIMIT, useAdminRoles } from '@/lib/use-admin-access';
import { useAuth } from '@/lib/use-auth';
import { useMyRoles } from '@/lib/use-my-roles';
import {
  isPortalPagePath,
  useChangesEndedElsewhere,
  usePageAccessAffectedPages,
  usePageAccessCycle,
  usePageAccessOperationRunner,
} from '@/lib/use-page-access';
import { memberDirectorySource } from '@/lib/user-picker-sources';
import { cn } from '@/lib/utils';
import { PageAccessOperationRecovery } from './page-access-operation-recovery';
import { PageLinkShareSection } from './page-link-share-section';

type Row = BindingRow;

/**
 * An edit and the state it was started from, fixed together: an install carries the inherited source it
 * compares against, a replacement the own revision. A later read never moves either.
 */
type Draft = { kind: 'install'; rows: Row[]; source: PageAccessInheritedSource } | { kind: 'replace'; rows: Row[]; expectedRevision: string };

/** A removal under review: the current own revision and the inherited policy it lands on, captured together. */
type Removal = { expectedRevision: string; preview: PageAccessInheritedPolicy };

/** A confirmation held back for the request it was given for: its digest and the reason it named. */
type CarriedConfirmation = { digest: string; reason: PageAccessDestructiveReason };

/**
 * A refusal that asked for a destructive confirmation, bound to the exact request, digest and reason it named. The
 * link-claim warning also says how many people who joined by link lose access and whether shared links stop working,
 * and the two kinds are asked one after the other: `carried` is the confirmation of the other kind given earlier, sent
 * together with this one.
 */
type Confirmation = {
  request: PageAccessRequest;
  digest: string;
  reason: PageAccessDestructiveReason;
  linkClaimantCount?: number | null;
  linkShareRevoked?: boolean | null;
  /** The settings being sent let everyone open the Page, so the people who joined by link still can. */
  stillReadable?: boolean;
  carried?: CarriedConfirmation;
};

type ManagerPolicy = Extract<PageAccessPolicy, { view: 'manager' }>;

/** The wording of a confirmation: losing one's own MANAGE is a request to whoever still manages the Page, not an operator's recovery. */
const confirmationCopy = (confirmation: Confirmation) => {
  const removal = confirmation.request.method === 'delete';
  if (confirmation.reason === 'link-claims-retired') {
    const { title, body } = linkClaimRetirementCopy({
      count: confirmation.linkClaimantCount ?? null,
      linkShareRevoked: confirmation.linkShareRevoked ?? null,
      stillReadable: confirmation.stillReadable,
    });
    return { guidance: false, title, body, apply: m['edit.page_access.confirm_link_claims_apply']() };
  }
  if (confirmation.reason !== 'caller-loses-manage') {
    return {
      guidance: true,
      title: m['edit.page_access.confirm_title'](),
      body: m['edit.page_access.confirm_body'](),
      apply: m['edit.page_access.confirm_apply'](),
    };
  }
  return {
    guidance: false,
    title: m['edit.page_access.confirm_self_title'](),
    body: removal ? m['edit.page_access.confirm_self_remove_body']() : m['edit.page_access.confirm_self_body'](),
    apply: removal ? m['edit.page_access.confirm_self_remove_apply']() : m['edit.page_access.confirm_self_apply'](),
  };
};

type NoticeKind =
  | 'saved'
  | 'stale'
  | 'forbidden'
  | 'not-found'
  | 'model-required'
  | 'root-follows-default'
  | 'held'
  | 'blocked'
  | 'confirm-again'
  | 'earlier-applied'
  | 'earlier-failed'
  | 'link-claims-resubmit'
  | 'link-claims-remove-again'
  | 'link-claims-redo';
type Notice = { kind: NoticeKind } | { kind: 'failed'; code: string };

/** The refusals that end the edit: what was not sent is dropped, the notice says why, and the Page is read again. */
const SETTLING_REFUSALS: Readonly<Partial<Record<string, NoticeKind>>> = {
  PAGE_NOT_FOUND: 'not-found',
  PAGE_NOT_GRANTED: 'forbidden',
  POLICY_MODEL_REQUIRED: 'model-required',
  ROOT_PAGE_FOLLOWS_DEFAULT: 'root-follows-default',
};

const NOTICE_TEXT: Record<NoticeKind, () => string> = {
  saved: () => m['edit.page_access.saved'](),
  stale: () => m['edit.page_access.stale'](),
  forbidden: () => m['edit.page_access.forbidden'](),
  'not-found': () => m['edit.page_access.not_found'](),
  'model-required': () => m['edit.page_access.model_required'](),
  'root-follows-default': () => m['edit.page_access.root_refused'](),
  held: () => m['edit.page_access.held_pending'](),
  blocked: () => m['edit.page_access.held_blocked'](),
  'confirm-again': () => m['edit.page_access.confirm_again'](),
  'earlier-applied': () => m['edit.page_access.earlier_applied'](),
  'earlier-failed': () => m['edit.page_access.earlier_failed'](),
  'link-claims-resubmit': () => m['edit.page_access.link_claims_resubmit'](),
  'link-claims-remove-again': () => m['edit.page_access.link_claims_remove_again'](),
  'link-claims-redo': () => m['edit.page_access.link_claims_redo'](),
};

const inheritedFromText = (from: PageAccessInheritedFrom | null): string | null => {
  if (!from) return null;
  if (from.kind === 'root') return m['edit.page_access.inherited_from_root']();
  return from.path === null ? m['edit.page_access.inherited_from_hidden']() : m['edit.page_access.inherited_from_page']({ path: from.path });
};

/** The same source as a bare value, for a row whose label already says "inherited from". */
const inheritedSourceText = (from: PageAccessInheritedFrom): string => {
  if (from.kind === 'root') return m['edit.page_access.source_root']();
  return from.path ?? m['edit.page_access.source_hidden']();
};

/**
 * The bindings with everyone first. A policy that leaves everyone out shows it at `none`: a Role at `none` takes no
 * part in a policy, which is how the API stores it (it refuses a Role binding at `none`).
 */
const withEveryoneAtNone = (bindings: readonly Row[], everyoneRoleId: string): Row[] => withEveryoneFirst(bindings, everyoneRoleId, 'none');

/** The everyone row may be `none`; only a user row can be sent at `none`. */
const EVERYONE_LEVELS = ['none', ...levelsFor('role')] as const;

/** Whether a row is sent: everyone at `none` is the policy leaving everyone out. */
const isSent = (row: Row): boolean => !(row.principalType === 'role' && row.level === 'none');

const requestOf = (draft: Draft): PageAccessRequest => {
  const bindings = draft.rows.filter(isSent).map((row) => ({ ...row }));
  return draft.kind === 'install'
    ? { method: 'put', body: { expectedRevision: null, expectedInheritedSource: { ...draft.source }, bindings } }
    : { method: 'put', body: { expectedRevision: draft.expectedRevision, bindings } };
};

const removalRequestOf = (removal: Removal): PageAccessRequest => ({
  method: 'delete',
  body: {
    expectedRevision: removal.expectedRevision,
    expectedInheritedSource: { policyId: removal.preview.policyId, headRevision: removal.preview.headRevision },
  },
});

/** The same request without its confirmation: what a code-only refusal is sent again as, under a new key. */
const CONFIRMATION_FIELDS = new Set(['confirmDestructive', 'confirmationDigest', 'confirmationReason', 'linkClaimConfirmationDigest']);
const unconfirmed = (request: PageAccessRequest): PageAccessRequest =>
  ({ method: request.method, body: Object.fromEntries(Object.entries(request.body).filter(([key]) => !CONFIRMATION_FIELDS.has(key))) }) as PageAccessRequest;

const sameRequest = (a: PageAccessRequest, b: PageAccessRequest): boolean => JSON.stringify(unconfirmed(a)) === JSON.stringify(unconfirmed(b));

/** The confirmations a request was sent with: the link-claim digest, and the one of any other reason. */
const heldConfirmations = (request: PageAccessRequest): { existing?: CarriedConfirmation; link?: CarriedConfirmation } => {
  const body = request.body as Record<string, unknown>;
  if (body.confirmDestructive !== true || typeof body.confirmationDigest !== 'string' || typeof body.confirmationReason !== 'string') return {};
  const first = { digest: body.confirmationDigest, reason: body.confirmationReason as PageAccessDestructiveReason };
  if (first.reason === 'link-claims-retired') return { link: first };
  const carried =
    typeof body.linkClaimConfirmationDigest === 'string' ? { digest: body.linkClaimConfirmationDigest, reason: 'link-claims-retired' as const } : undefined;
  return { existing: first, ...(carried ? { link: carried } : {}) };
};

/** The request with only the link-claim confirmation: what a refusal that gave no digest of its own asks again with. */
const withLinkConfirmation = (request: PageAccessRequest, link: CarriedConfirmation | undefined): PageAccessRequest =>
  link
    ? ({
        method: request.method,
        body: { ...request.body, confirmDestructive: true, confirmationDigest: link.digest, confirmationReason: 'link-claims-retired' },
      } as PageAccessRequest)
    : request;

const confirmed = (confirmation: Confirmation): PageAccessRequest => {
  const own = { digest: confirmation.digest, reason: confirmation.reason };
  const [existing, link]: (CarriedConfirmation | undefined)[] =
    confirmation.reason === 'link-claims-retired' ? [confirmation.carried, own] : [own, confirmation.carried];
  const first = (existing ?? link) as CarriedConfirmation;
  return {
    method: confirmation.request.method,
    body: {
      ...confirmation.request.body,
      confirmDestructive: true,
      confirmationDigest: first.digest,
      confirmationReason: first.reason,
      ...(existing && link ? { linkClaimConfirmationDigest: link.digest } : {}),
    },
  } as PageAccessRequest;
};

interface PagePermissionPanelProps {
  pageId: string | null;
  pagePath: string;
  open: boolean;
}

/**
 * A Page's access, shown outside the Page content: what the reader may do and where the settings come from and,
 * under model authority, who holds which level — editable by a manager, read-only to anyone else. Each open reads afresh (Q-3); a sent change is
 * held by the client store until its result is final (Q-4), so closing this panel never loses it.
 */
export function PagePermissionPanel({ pageId, pagePath, open }: PagePermissionPanelProps) {
  const { user } = useAuth();
  const actorId = user?.id ?? null;
  const { cycle, summary, reload } = usePageAccessCycle(pageId, open);
  const runner = usePageAccessOperationRunner({ actorId, pageId, pagePath });

  const [draft, setDraft] = useState<Draft | null>(null);
  const [removal, setRemoval] = useState<Removal | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  // The last confirmation asked for, latched so the dialog keeps its wording while it animates closed.
  const [lastConfirmation, setLastConfirmation] = useState<Confirmation | null>(null);
  if (confirmation && confirmation !== lastConfirmation) setLastConfirmation(confirmation);
  const copy = lastConfirmation ? confirmationCopy(lastConfirmation) : null;
  const [notice, setNotice] = useState<Notice | null>(null);
  const [bindingErrors, setBindingErrors] = useState<{ index: number; code: string }[]>([]);
  const [sending, setSending] = useState(false);
  // What a late answer is checked against: the turn the panel was opened in and the edit it was sent for.
  const openTurn = useRef(0);
  const edit = useRef({ draft, removal });
  useEffect(() => {
    if (open) openTurn.current += 1;
  }, [open]);
  useEffect(() => {
    edit.current = { draft, removal };
  }, [draft, removal]);

  const discardLocal = () => {
    setDraft(null);
    setRemoval(null);
    setConfirmation(null);
    setBindingErrors([]);
  };

  const ready = cycle.status === 'ready' ? cycle : null;
  const modelSummary = ready?.summary.authorityMode === 'model' ? ready.summary : null;
  const policy = modelSummary ? (ready?.policy ?? null) : null;
  const manageable = policy?.view === 'manager';
  const portal = isPortalPagePath(pagePath);
  // In a user page's range that user's own row is fixed: the server keeps their `manage` whatever is sent.
  const homeName = userHomeNameOf(pagePath);
  const ownerId = policy ? ownerRowId(policy, homeName) : null;
  // Following the default with the owner added reads as "inherited from the default", which alone would hide that row.
  const followsDefaultForOwner =
    ownerId !== null &&
    policy?.policyState === 'inherited' &&
    modelSummary?.inheritedFrom?.kind === 'root' &&
    policy.bindings.some((binding) => binding.principalId === ownerId && binding.level === 'manage');
  // Read as soon as the summary says the caller manages a portal, alongside the policy; a cycle that turns out not
  // to manage it drops the list, and every new cycle reads the region afresh.
  const showAffected = portal && summary?.authorityMode === 'model' && summary.canManage && cycle.status !== 'error' && !(ready && !manageable);

  // Adjusted during render: closing (Esc, outside click, the drawer, a forced close) drops what was not sent, and a
  // cycle that can no longer manage drops every edit and confirmation it held. Sent requests stay in the store.
  const [seen, setSeen] = useState({ open, cycle });
  if (seen.open !== open || seen.cycle !== cycle) {
    setSeen({ open, cycle });
    const closed = !open;
    if (closed || cycle.status === 'error' || (cycle.status === 'ready' && !manageable)) {
      discardLocal();
      if (closed) setNotice(null);
    }
  }

  const send = async (request: PageAccessRequest): Promise<void> => {
    const sentFor = { turn: openTurn.current, ...edit.current };
    setSending(true);
    setBindingErrors([]);
    try {
      const result = await runner.run(request);
      if (result.kind === 'blocked') {
        setNotice({ kind: 'blocked' });
        return;
      }
      await followUp(request, result.outcome, sentFor);
    } finally {
      setSending(false);
    }
  };

  /**
   * What an answer leads to, from a first send or from a status check that resent it. A confirmation is asked only
   * while the panel is still in the turn and on the edit the request was sent for: an answer that arrives after the
   * panel was closed, or the edit changed, is a late refusal and asks nothing.
   */
  const followUp = async (
    request: PageAccessRequest | null,
    outcome: PageAccessOutcome,
    sentFor?: { turn: number; draft: Draft | null; removal: Removal | null },
  ): Promise<void> => {
    const stillCurrent = () =>
      sentFor === undefined || (sentFor.turn === openTurn.current && sentFor.draft === edit.current.draft && sentFor.removal === edit.current.removal);
    if (outcome.kind === 'succeeded') {
      discardLocal();
      setNotice({ kind: 'saved' });
      reload();
      return;
    }
    // Followed by its progress below; neither a failure nor "not finished".
    if (outcome.kind === 'running') {
      setNotice(null);
      return;
    }
    if (outcome.kind !== 'failed') {
      setNotice({ kind: 'held' });
      return;
    }
    if (outcome.status >= 500 || outcome.code === 'AUTHORIZATION_OPERATION_IN_PROGRESS') {
      setNotice({ kind: 'held' });
      return;
    }
    switch (outcome.code) {
      case 'DESTRUCTIVE_CONFIRMATION_REQUIRED': {
        // A change that ended this way names no digest, so nothing is sent again on its own: the edit stays to be saved.
        if (!request) {
          setNotice({ kind: 'confirm-again' });
          return;
        }
        const held = heldConfirmations(request);
        if (outcome.details?.reason === 'link-claims-retired') {
          const warning = LinkClaimRetirementConfirmationSchema.safeParse(outcome.details);
          // A warning that lost a field is shown as an ordinary failure and never asked again on its own.
          if (!warning.success) {
            setNotice({ kind: 'failed', code: outcome.code });
            return;
          }
          if (!stillCurrent()) return;
          setConfirmation({
            request: unconfirmed(request),
            digest: warning.data.digest,
            reason: 'link-claims-retired',
            linkClaimantCount: warning.data.linkClaimantCount,
            linkShareRevoked: warning.data.linkShareRevoked,
            stillReadable: (request.method === 'put' ? request.body.bindings : (edit.current.removal?.preview.bindings ?? [])).some(
              (binding) => binding.principalType === 'role' && binding.principalId === policy?.everyoneRoleId,
            ),
            ...(held.existing ? { carried: held.existing } : {}),
          });
          return;
        }
        const digest = outcome.details?.digest;
        const reason = outcome.details?.reason as PageAccessDestructiveReason | undefined;
        if (digest && reason) {
          if (!stillCurrent()) return;
          setConfirmation({ request: unconfirmed(request), digest, reason, ...(held.link ? { carried: held.link } : {}) });
          return;
        }
        // A replayed refusal names no digest: read again, then ask anew under a new key. The link-claim confirmation
        // already given goes along; the question about it is not asked twice.
        reload();
        await send(withLinkConfirmation(unconfirmed(request), held.link));
        return;
      }
      case 'POLICY_REVISION_STALE':
        setConfirmation(null);
        setNotice({ kind: 'stale' });
        return;
      case 'VALIDATION_ERROR':
        setBindingErrors(outcome.details?.bindingErrors ?? []);
        setNotice({ kind: 'failed', code: outcome.code });
        return;
      default: {
        const settled = SETTLING_REFUSALS[outcome.code];
        if (!settled) {
          setNotice({ kind: 'failed', code: outcome.code });
          return;
        }
        discardLocal();
        setNotice({ kind: settled });
        reload();
      }
    }
  };

  // Only an open edit that is the ended change itself goes with it; any other was never applied.
  const hasOtherEdit = (entry: HeldPageAccessOperation | null): boolean => {
    const { draft: openDraft, removal: openRemoval } = edit.current;
    const open = openRemoval ? removalRequestOf(openRemoval) : openDraft ? requestOf(openDraft) : null;
    return open !== null && !(entry && sameRequest(open, { method: entry.method, body: entry.body } as PageAccessRequest));
  };

  const onRecheckOutcome = (entry: HeldPageAccessOperation, outcome: PageAccessOutcome) => {
    if (outcome.kind === 'succeeded' && hasOtherEdit(entry)) {
      setNotice({ kind: 'earlier-applied' });
      return;
    }
    // The request that was checked is gone from the store, and so is the dialog it would have asked in: say that the
    // change was not applied, and where to start it again from what is still on the panel.
    if (outcome.kind === 'failed' && outcome.code === 'DESTRUCTIVE_CONFIRMATION_REQUIRED' && outcome.details?.reason === 'link-claims-retired') {
      const kept = entry.method === 'put' ? edit.current.draft !== null : edit.current.removal !== null;
      setNotice({ kind: !kept ? 'link-claims-redo' : entry.method === 'put' ? 'link-claims-resubmit' : 'link-claims-remove-again' });
      return;
    }
    void followUp({ method: entry.method, body: entry.body } as PageAccessRequest, outcome);
  };

  /**
   * A running change ended, as its progress says. Its request is not passed on: a progress answer carries no digest,
   * and re-sending a request by itself would apply a change the reader only reopened the panel to look at.
   */
  const onRunningFinished = (entry: HeldPageAccessOperation | null, outcome: PageAccessOutcome) => {
    // A panel reopened while the Page was held could not read it then.
    if (cycle.status === 'error') reload();
    if (hasOtherEdit(entry)) {
      setNotice({ kind: outcome.kind === 'failed' ? 'earlier-failed' : 'earlier-applied' });
      return;
    }
    void followUp(null, outcome);
  };

  // Another tab saw a change to this Page end, and this tab's row for it left with its record.
  useChangesEndedElsewhere((ended) => {
    if (ended.some((record) => record.pageId === pageId)) reload();
  });

  /** C-3: a stale edit is never re-sent with a fresh source; the caller reads the latest and edits again. */
  const reviewLatest = () => {
    discardLocal();
    setNotice(null);
    reload();
  };

  const settingsHeadingId = useId();
  const recovery = <PageAccessOperationRecovery actorId={actorId} pageId={pageId} onRecheckOutcome={onRecheckOutcome} onRunningFinished={onRunningFinished} />;

  if (pageId === null) {
    return <p className="text-muted-foreground text-sm">{m['edit.page_access.unsaved']()}</p>;
  }

  return (
    <div className="space-y-6" data-testid="page-permission-panel">
      {recovery}
      {notice && <NoticeLine notice={notice} onReview={reviewLatest} />}
      {(cycle.status === 'loading' || cycle.status === 'idle') && <LoadingSpinner message={m['edit.page_access.loading']()} />}
      {cycle.status === 'error' && (
        <Alert variant="destructive">
          <AlertDescription>
            <p>{cycle.error.status === 404 ? m['edit.page_access.not_found']() : m['edit.page_access.load_failed']()}</p>
            {/* C-4: a Page whose settings cannot be verified is repaired by an operator; nothing here repairs it. */}
            {cycle.error.status === 404 && <RecoveryGuidance admin={user?.admin === true} />}
          </AlertDescription>
        </Alert>
      )}
      {modelSummary && (
        <dl
          className="bg-muted/40 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 rounded-md border p-3 text-sm"
          data-testid="page-access-summary"
        >
          <StatusRow label={m['edit.page_access.status_level']()}>
            <span className="bg-background inline-flex rounded-md border px-2 py-0.5 text-xs font-medium" data-testid="page-access-your-level">
              {levelLabel(modelSummary.effectiveLevel)}
            </span>
          </StatusRow>
          <StatusRow label={m['edit.page_access.status_state']()}>
            {modelSummary.ownPolicyAllowed ? (
              followsDefaultForOwner && homeName ? (
                m['edit.page_access.state_follows_default_owner']({ name: homeName })
              ) : modelSummary.policyState !== 'explicit' ? (
                m['edit.page_access.state_inherited']()
              ) : portal ? (
                m['edit.page_access.state_explicit_portal']()
              ) : (
                m['edit.page_access.state_explicit']()
              )
            ) : (
              <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span>{m['edit.page_access.root_follows_default']()}</span>
                {user?.admin === true && (
                  <Link href="/admin/access" className="text-xs underline underline-offset-4">
                    {m['edit.page_access.root_edit_default']()}
                  </Link>
                )}
              </span>
            )}
          </StatusRow>
          {modelSummary.ownPolicyAllowed && modelSummary.inheritedFrom && (
            <StatusRow label={m['edit.page_access.status_source']()}>
              <span className="block truncate" title={inheritedSourceText(modelSummary.inheritedFrom)} data-testid="page-access-inherited-from">
                {inheritedSourceText(modelSummary.inheritedFrom)}
              </span>
            </StatusRow>
          )}
        </dl>
      )}
      {modelSummary && ready?.policyError && (
        <Alert variant="destructive">
          <AlertDescription>{ready.policyError.status === 404 ? m['edit.page_access.not_found']() : m['edit.page_access.load_failed']()}</AlertDescription>
        </Alert>
      )}

      {modelSummary && policy && (
        <section className="space-y-3" aria-labelledby={settingsHeadingId}>
          <h3 id={settingsHeadingId} className="text-sm font-semibold">
            {m['edit.page_access.settings_heading']()}
          </h3>
          {policy.view === 'reader' ? (
            // A reader who cannot manage the Page sees the bindings only; their copy of the policy carries nothing an edit needs.
            <BindingList bindings={policy.bindings} names={policy} lockedUserId={ownerId} />
          ) : (
            <PolicyEditor
              ownerId={ownerId}
              pageId={pageId}
              policy={policy}
              ownPolicyAllowed={modelSummary.ownPolicyAllowed}
              portal={portal}
              draft={draft}
              removal={removal}
              bindingErrors={bindingErrors}
              locked={sending || runner.isHolding || notice?.kind === 'stale'}
              // A refusal's binding errors are indexed by the bindings that were sent, so any edit drops them.
              onDraft={(next) => {
                setDraft(next);
                setConfirmation(null);
                setBindingErrors([]);
              }}
              onRemoval={(next) => {
                setRemoval(next);
                setConfirmation(null);
                setBindingErrors([]);
              }}
              onSave={() => draft && void send(requestOf(draft))}
              onRemove={() => removal && void send(removalRequestOf(removal))}
            />
          )}
        </section>
      )}

      {/* Below the editor and apart from it, so a long list never pushes the settings out of view. */}
      {showAffected && <AffectedPages pageId={pageId} />}

      <AlertDialog open={confirmation !== null && open} onOpenChange={(next) => !next && setConfirmation(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{copy?.title}</AlertDialogTitle>
            <AlertDialogDescription className="whitespace-pre-line">{copy?.body}</AlertDialogDescription>
          </AlertDialogHeader>
          {/* Someone else still manages the Page when only the caller loses MANAGE, and a link-claim warning is no recovery matter, so no operator recovery is offered then. */}
          {copy?.guidance && <RecoveryGuidance admin={user?.admin === true} />}
          <AlertDialogFooter>
            <AlertDialogCancel>{m['common.cancel']()}</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={sending}
              onClick={() => {
                if (!confirmation) return;
                const request = confirmed(confirmation);
                setConfirmation(null);
                void send(request);
              }}
            >
              {copy?.apply}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * A portal's reach: the Pages below it that follow its policy, and apart from them the deeper Pages that keep their
 * own. Mounted only while a cycle says its caller manages the portal, so every open and every reload reads the region anew.
 */
function AffectedPages({ pageId }: { pageId: string }) {
  const query = usePageAccessAffectedPages(pageId);
  return (
    <section className="space-y-5 border-t pt-6 text-sm" data-testid="page-access-affected">
      {query.isPending ? (
        <LoadingSpinner message={m['common.loading']()} />
      ) : query.isError ? (
        <p className="text-destructive" role="alert">
          {m['edit.page_access.affected_load_failed']()}
        </p>
      ) : (
        <>
          {query.data.affected.total === 0 ? (
            <p className="text-muted-foreground">{m['edit.page_access.affected_none']()}</p>
          ) : (
            <AffectedGroup
              title={m['edit.page_access.affected_title']({ count: query.data.affected.total })}
              group={query.data.affected}
              testId="page-access-affected-pages"
            />
          )}
          {query.data.ownPolicy.total > 0 && (
            <AffectedGroup
              title={m['edit.page_access.own_policy_title']({ count: query.data.ownPolicy.total })}
              note={m['edit.page_access.own_policy_note']()}
              group={query.data.ownPolicy}
              testId="page-access-own-policy-pages"
            />
          )}
          {query.data.truncated && <p className="text-muted-foreground text-xs">{m['edit.page_access.affected_truncated']()}</p>}
        </>
      )}
    </section>
  );
}

function AffectedGroup({ title, note, group, testId }: { title: string; note?: string; group: PageAccessAffectedGroup; testId: string }) {
  const more = group.total - group.hiddenCount - group.pages.length;
  return (
    <div className="space-y-2" data-testid={testId}>
      <div className="space-y-0.5">
        <h3 className="text-sm font-semibold">{title}</h3>
        {note && <p className="text-muted-foreground text-xs">{note}</p>}
      </div>
      {group.pages.length > 0 && (
        <ul className="max-h-60 divide-y overflow-y-auto rounded-md border">
          {group.pages.map((page) => (
            <li key={page.pageId} className="min-w-0">
              <Link href={pagePathToHref(page.path)} title={page.path} className="hover:bg-muted/50 flex min-w-0 items-baseline gap-2 px-3 py-1.5">
                <span className="max-w-[60%] shrink-0 truncate font-medium">{pageDisplayName(page.path) || page.path}</span>
                <span className="text-muted-foreground min-w-0 truncate text-xs">{pageDisplayParent(page.path)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {(more > 0 || group.hiddenCount > 0) && (
        <div className="text-muted-foreground space-y-0.5 text-xs">
          {more > 0 && <p>{m['edit.page_access.affected_more']({ count: more })}</p>}
          {group.hiddenCount > 0 && <p>{m['edit.page_access.affected_hidden']({ count: group.hiddenCount })}</p>}
        </div>
      )}
    </div>
  );
}

/** One label and value of the status block. */
function StatusRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

/** C-4: who repairs a Page nobody can manage — the operator, through the recovery listing. No repair action is promised. */
function RecoveryGuidance({ admin }: { admin: boolean }) {
  return (
    <div className="space-y-1">
      <p className="text-muted-foreground text-sm">{admin ? m['edit.page_access.confirm_admin_repair']() : m['edit.page_access.confirm_contact_admin']()}</p>
      {admin && (
        <Link href="/admin/access#permission-recovery" className="text-sm underline">
          {m['edit.page_access.confirm_admin_link']()}
        </Link>
      )}
    </div>
  );
}

/** The refusals that keep the edit: the caller can send it again, or take it to an administrator. */
function failedText(code: string): string {
  if (code === 'CONFLICT') return m['edit.page_access.conflict']();
  if (code === 'POLICY_UNUSABLE') return m['edit.page_access.unusable']();
  return m['edit.page_access.failed']({ code });
}

function NoticeLine({ notice, onReview }: { notice: Notice; onReview: () => void }) {
  const text = notice.kind === 'failed' ? failedText(notice.code) : NOTICE_TEXT[notice.kind]();
  const variant =
    notice.kind === 'saved' ? 'success' : notice.kind === 'failed' || notice.kind === 'forbidden' || notice.kind === 'not-found' ? 'destructive' : 'default';
  return (
    <Alert variant={variant} role={notice.kind === 'saved' ? 'status' : 'alert'}>
      <AlertDescription className="gap-2">
        <p>{text}</p>
        {(notice.kind === 'stale' || notice.kind === 'earlier-applied' || notice.kind === 'earlier-failed') && (
          <Button type="button" size="sm" variant="outline" onClick={onReview}>
            {m['edit.page_access.reload']()}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}

/**
 * The user row of the page range's own user, by the name the policy read gives it. Only a `manage` row is theirs to keep:
 * a lower one is on a Page the server did not give them, where it may be changed and removed like any other.
 */
function ownerRowId(policy: PageAccessPolicy, homeName: string | null): string | null {
  if (homeName === null) return null;
  const owner = policy.bindings.find(
    (binding) => binding.principalType === 'user' && binding.level === 'manage' && policy.userNames[binding.principalId]?.username === homeName,
  );
  return owner?.principalId ?? null;
}

interface PolicyEditorProps {
  /** The user whose row stays as it is, or null. */
  ownerId: string | null;
  pageId: string;
  policy: ManagerPolicy;
  /** From the summary: whether this Page may hold a policy of its own. */
  ownPolicyAllowed: boolean;
  /** A portal's own policy also reaches the pages below it that have none. */
  portal: boolean;
  draft: Draft | null;
  removal: Removal | null;
  bindingErrors: { index: number; code: string }[];
  locked: boolean;
  onDraft: (draft: Draft | null) => void;
  onRemoval: (removal: Removal | null) => void;
  onSave: () => void;
  onRemove: () => void;
}

function PolicyEditor({
  ownerId,
  pageId,
  policy,
  ownPolicyAllowed,
  portal,
  draft,
  removal,
  bindingErrors,
  locked,
  onDraft,
  onRemoval,
  onSave,
  onRemove,
}: PolicyEditorProps) {
  const everyoneRoleId = policy.everyoneRoleId;
  // The policy read names every user it binds; users picked since are found through the member directory every signed-in user reads.
  const knownUsers = useKnownUsers(policy.userNames);
  const bindableRoles = useBindableRoles(draft !== null);
  const linkHelpId = useId();
  const startingRows = useMemo(() => withEveryoneAtNone(policy.bindings, everyoneRoleId), [policy.bindings, everyoneRoleId]);

  if (removal) {
    return (
      <section className="space-y-3" aria-label={m['edit.page_access.revert_preview_title']()} data-testid="page-access-removal-preview">
        <p className="text-sm font-medium">{m['edit.page_access.revert_preview_title']()}</p>
        <p className="text-sm">{inheritedFromText(removal.preview.inheritedFrom)}</p>
        <BindingList bindings={removal.preview.bindings} names={policy} resolveUser={knownUsers.resolve} lockedUserId={ownerId} />
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="destructive" disabled={locked} onClick={onRemove}>
            {m['edit.page_access.revert_confirm']()}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => onRemoval(null)}>
            {m['common.cancel']()}
          </Button>
        </div>
      </section>
    );
  }

  if (!draft) {
    return (
      <section className="space-y-3">
        <BindingList bindings={policy.bindings} names={policy} resolveUser={knownUsers.resolve} lockedUserId={ownerId} />
        {policy.bindings.some((binding) => binding.principalType === 'linkClaimant') && <PageLinkShareSection pageId={pageId} />}
        <div className="flex flex-wrap gap-2">
          {policy.policyState === 'inherited' ? (
            ownPolicyAllowed && (
              <Button
                type="button"
                size="sm"
                disabled={locked}
                onClick={() =>
                  onDraft({
                    kind: 'install',
                    rows: startingRows.map((row) => ({ ...row })),
                    source: { policyId: policy.policyId, headRevision: policy.headRevision },
                  })
                }
              >
                {portal ? m['edit.page_access.create_own_portal']() : m['edit.page_access.create_own']()}
              </Button>
            )
          ) : (
            <>
              <Button
                type="button"
                size="sm"
                disabled={locked || policy.expectedRevision === null}
                onClick={() =>
                  policy.expectedRevision &&
                  onDraft({
                    kind: 'replace',
                    rows: startingRows.map((row) => ({ ...row })),
                    expectedRevision: policy.expectedRevision,
                  })
                }
              >
                {m['edit.page_access.edit_own']()}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={locked || policy.expectedRevision === null || policy.inheritedPolicy === null}
                onClick={() =>
                  policy.expectedRevision &&
                  policy.inheritedPolicy &&
                  onRemoval({ expectedRevision: policy.expectedRevision, preview: structuredClone(policy.inheritedPolicy) })
                }
              >
                {m['edit.page_access.revert']()}
              </Button>
            </>
          )}
        </div>
        {policy.policyState === 'explicit' && policy.inheritedPolicy === null && (
          <p className="text-muted-foreground text-sm">{m['edit.page_access.revert_preview_unavailable']()}</p>
        )}
      </section>
    );
  }

  const rows = draft.rows;
  const setRows = (next: Row[]) => onDraft({ ...draft, rows: next });
  const update = (index: number, patch: Partial<Row>) => setRows(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const linkIndex = rows.findIndex((row) => row.principalType === 'linkClaimant');
  // The API indexes its errors by the bindings sent, which skip an everyone row at `none`.
  const sentIndexOf = (index: number) => rows.slice(0, index).filter(isSent).length;
  const errorFor = (index: number) => (index >= 0 && isSent(rows[index]) ? bindingErrors.find((error) => error.index === sentIndexOf(index)) : undefined);
  const empty = !rows.some(isSent);
  const linkError = errorFor(linkIndex);
  const everyoneError = errorFor(0);
  const listedUserIds = new Set(rows.filter((row) => row.principalType === 'user').map((row) => row.principalId));
  const listedRoleIds = new Set(rows.filter((row) => row.principalType === 'role').map((row) => row.principalId));

  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      <EveryoneLevelField
        levels={EVERYONE_LEVELS}
        value={rows[0].level}
        onChange={(level) => update(0, { level })}
        description={m['edit.page_access.everyone_level_help']()}
        error={everyoneError && <p className="text-destructive text-xs">{m['edit.page_access.binding_error']({ code: everyoneError.code })}</p>}
      />

      <div className="space-y-2">
        <h4 className="text-sm font-medium">{m['edit.page_access.individual_heading']()}</h4>
        {/* Labels the wide one-line layout; on a phone the cells wrap and each control names itself. */}
        {rows.some((row, index) => index > 0 && row.principalType !== 'linkClaimant') && (
          <div className={cn('text-muted-foreground hidden gap-2 text-xs font-medium sm:grid', ROW_GRID)} aria-hidden>
            <span>{m['edit.page_access.principal_type']()}</span>
            <span>{m['edit.page_access.principal_id']()}</span>
            <span>{m['edit.page_access.level']()}</span>
            <RemoveColumnSpacer />
          </div>
        )}
        {rows.map((row, index) => {
          // Everyone has its own field above; the link holder its own toggle below.
          if (index === 0 || row.principalType === 'linkClaimant') return null;
          if (row.principalType === 'user' && row.principalId === ownerId) {
            return (
              <div key={`owner-${row.principalId}`} className="space-y-1" data-testid="page-access-owner-row">
                <div className={cn('grid items-center gap-2', ROW_GRID)}>
                  <FixedCell muted={false}>{m['edit.page_access.principal_user']()}</FixedCell>
                  <div className="order-last col-span-3 min-w-0 sm:order-none sm:col-span-1">
                    <FixedCell muted={false}>{principalLabel(row, policy, knownUsers.resolve)}</FixedCell>
                  </div>
                  <FixedCell muted={false}>{levelLabel(row.level)}</FixedCell>
                  <RemoveColumnSpacer />
                </div>
                <p className="text-muted-foreground text-xs">{m['edit.page_access.owner_locked']()}</p>
              </div>
            );
          }
          const levels = levelsFor(row.principalType);
          const error = errorFor(index);
          return (
            <div key={`${index}-${row.principalType}`} className="space-y-1" data-testid="page-access-row">
              {/* Narrow: type, level and remove on one line, the target under them. Wider: one line in that order. */}
              <div className={cn('grid items-center gap-2', ROW_GRID)}>
                <OptionSelect
                  label={m['edit.page_access.principal_type']()}
                  value={row.principalType}
                  options={principalTypeOptions(ROW_PRINCIPAL_TYPES)}
                  onChange={(principalType) =>
                    update(index, {
                      principalType,
                      principalId: '',
                      level: principalType === 'role' && row.level === 'none' ? 'read' : row.level,
                    })
                  }
                />
                <div className="order-last col-span-3 min-w-0 sm:order-none sm:col-span-1">
                  {row.principalType === 'user' ? (
                    <UserPicker
                      source={memberDirectorySource}
                      value={row.principalId}
                      resolve={knownUsers.resolve}
                      takenIds={listedUserIds}
                      ariaLabel={m['user_picker.search_label']()}
                      onChange={(user) => {
                        if (user) knownUsers.remember(user);
                        update(index, { principalId: user?._id ?? '' });
                      }}
                    />
                  ) : (
                    <RoleTarget
                      value={row.principalId}
                      bindable={bindableRoles}
                      boundNames={policy.roleNames}
                      takenIds={listedRoleIds}
                      onChange={(principalId) => update(index, { principalId })}
                    />
                  )}
                </div>
                <OptionSelect
                  label={m['edit.page_access.level']()}
                  value={row.level}
                  options={levelOptions(levels, row.level)}
                  onChange={(level) => update(index, { level })}
                />
                <RemoveRowButton onClick={() => setRows(rows.filter((_, i) => i !== index))} />
              </div>
              {error && <p className="text-destructive text-xs">{m['edit.page_access.binding_error']({ code: error.code })}</p>}
            </div>
          );
        })}
        <div className="flex flex-wrap gap-1">
          <Button type="button" variant="ghost" size="sm" onClick={() => setRows([...rows, { principalType: 'role', principalId: '', level: 'read' }])}>
            <Plus />
            {m['edit.page_access.add_role']()}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setRows([...rows, { principalType: 'user', principalId: '', level: 'read' }])}>
            <Plus />
            {m['edit.page_access.add_user']()}
          </Button>
        </div>
      </div>

      <div className="space-y-2 rounded-md border p-3">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            aria-describedby={linkHelpId}
            checked={linkIndex >= 0}
            onChange={(e) =>
              setRows(
                e.target.checked
                  ? [...rows, { principalType: 'linkClaimant', principalId: '*', level: 'read' }]
                  : rows.filter((row) => row.principalType !== 'linkClaimant'),
              )
            }
          />
          {m['edit.page_access.link_holder_toggle']()}
        </label>
        <p id={linkHelpId} className="text-muted-foreground pl-6 text-xs">
          {m['edit.page_access.link_holder_help']()}
        </p>
        {linkIndex >= 0 && (
          <div className="space-y-1 pl-6">
            <OptionSelect
              label={m['edit.page_access.principal_link_holder']()}
              className="w-fit"
              value={rows[linkIndex].level}
              options={levelOptions(levelsFor('linkClaimant'), rows[linkIndex].level)}
              onChange={(level) => update(linkIndex, { level })}
            />
            {linkError && <p className="text-destructive text-xs">{m['edit.page_access.binding_error']({ code: linkError.code })}</p>}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-start justify-between gap-3 border-t pt-4">
        <p className="text-muted-foreground min-w-0 flex-1 text-xs">{empty && m['edit.page_access.empty_policy_note']()}</p>
        <div className="flex flex-col items-end gap-1">
          <Button type="submit" size="sm" disabled={locked || empty}>
            {m['edit.page_access.save']()}
          </Button>
          <DiscardLink onClick={() => onDraft(null)}>{m['edit.page_access.discard']()}</DiscardLink>
        </div>
      </div>
    </form>
  );
}

/**
 * The bindings as a reader sees them, laid out like the editor: everyone's level apart above the role and user rows,
 * and the link holder apart below them.
 */
function BindingList({
  bindings,
  names,
  resolveUser,
  lockedUserId = null,
}: {
  bindings: readonly Row[];
  names: PrincipalNames;
  resolveUser?: (id: string) => ResolvedUser;
  lockedUserId?: string | null;
}) {
  const [everyone, ...rest] = withEveryoneAtNone(bindings, names.everyoneRoleId);
  const linkHolder = rest.find((row) => row.principalType === 'linkClaimant');
  const rows = rest.filter((row) => row.principalType !== 'linkClaimant');
  return (
    <div className="space-y-4 text-sm" data-testid="page-access-bindings">
      <ApartLevel label={m['edit.page_access.everyone_level_label']()} level={everyone.level} testId="page-access-everyone" />
      <div className="space-y-2">
        <h4 className="font-medium">{m['edit.page_access.individual_heading']()}</h4>
        {rows.length === 0 ? (
          <p className="text-muted-foreground text-xs">{m['edit.page_access.individual_none']()}</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {rows.map((binding) => (
              <li key={`${binding.principalType}:${binding.principalId}`} className="flex justify-between gap-2 px-3 py-1.5">
                <span className="min-w-0">
                  <span className="block truncate">{principalLabel(binding, names, resolveUser)}</span>
                  {binding.principalId === lockedUserId && <span className="text-muted-foreground block text-xs">{m['edit.page_access.owner_locked']()}</span>}
                </span>
                <span>{levelLabel(binding.level)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {linkHolder && <ApartLevel label={principalLabel(linkHolder, names)} level={linkHolder.level} testId="page-access-link-holder" />}
    </div>
  );
}

function ApartLevel({ label, level, testId }: { label: string; level: string; testId: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2" data-testid={testId}>
      <span className="font-medium">{label}</span>
      <span className="bg-background inline-flex rounded-md border px-2 py-0.5 text-xs font-medium">{levelLabel(level)}</span>
    </div>
  );
}

/** Narrow: type, level and remove on the first line. Wider: type, target, level and remove on one line. */
const ROW_GRID = 'grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:grid-cols-[7rem_minmax(0,1fr)_7rem_auto]';

/** The kinds a row can be switched between; the link holder has its own toggle. */
const ROW_PRINCIPAL_TYPES = ['role', 'user'] as const;

type BindableRoles = { roles: { id: string; name: string }[]; isPending: boolean; isError: boolean; anyRole: boolean };

/**
 * The Roles a manager may bind by name, never everyone (it has its own row). An administrator may bind any active
 * Role, read from the admin Role list; anyone else only the Roles they belong to, and never reads the admin list.
 */
function useBindableRoles(enabled: boolean): BindableRoles {
  const { user } = useAuth();
  const admin = user?.admin === true;
  const mine = useMyRoles({ enabled: enabled && !admin });
  const all = useAdminRoles({ limit: ADMIN_ROLE_LIST_LIMIT }, { enabled: enabled && admin });
  const source = admin ? all : mine;
  // A user's own Roles never include everyone: membership of it is implicit, so it is never listed as theirs.
  const roles = admin
    ? (all.data?.items ?? []).filter((role) => role.membership !== 'implicit-all').map((role) => ({ id: role.id, name: adminRoleOptionName(role) }))
    : (mine.data ?? []);
  return { roles, isPending: source.isPending, isError: source.isError, anyRole: admin };
}

/**
 * A Role row's target, chosen by name among the Roles the manager may bind. A bound Role outside that list stays
 * as it is for a manager who is not an administrator, shown by the name the policy read gave it, or as an unknown
 * Role when it has none (inactive or deleted); its level can still be changed and the row removed. An administrator
 * may move any row to another Role, so for them such a Role is the current choice of a select instead.
 */
function RoleTarget({
  value,
  bindable,
  boundNames,
  takenIds,
  onChange,
}: {
  value: string;
  bindable: BindableRoles;
  boundNames: Readonly<Record<string, string>>;
  takenIds: ReadonlySet<string>;
  onChange: (roleId: string) => void;
}) {
  const listed = bindable.roles.some((role) => role.id === value);
  const unlisted = value !== '' && !listed && !bindable.isPending;
  const unlistedName = boundNames[value] ?? m['edit.page_access.role_unknown']({ id: value });
  if (unlisted && !bindable.anyRole) return <FixedCell muted={boundNames[value] === undefined}>{unlistedName}</FixedCell>;
  const choices = bindable.roles.length + (unlisted ? 1 : 0);
  const placeholder = bindable.isPending
    ? m['common.loading']()
    : bindable.isError
      ? m['edit.page_access.own_roles_failed']()
      : choices === 0
        ? m['edit.page_access.no_own_roles']()
        : m['edit.page_access.role_placeholder']();
  return (
    <RoleSelect
      roles={bindable.roles}
      value={value}
      unlistedLabel={unlisted ? unlistedName : null}
      takenIds={takenIds}
      placeholder={placeholder}
      // With no Role to offer, the placeholder says why and there is nothing to open.
      disabled={choices === 0}
      onChange={onChange}
    />
  );
}
