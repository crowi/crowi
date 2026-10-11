'use client';

import type {
  DestructiveReason,
  PageAccessAffectedGroup,
  PageAccessInheritedFrom,
  PageAccessInheritedPolicy,
  PageAccessInheritedSource,
  PageAccessPolicy,
} from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  DiscardLink,
  FixedCell,
  levelOptions,
  OptionSelect,
  principalTypeOptions,
  RemoveColumnSpacer,
  RemoveRowButton,
  RoleSelect,
} from '@/components/page-access/binding-row-parts';
import { Button } from '@/components/ui/button';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { type ResolvedUser, UserPicker, useKnownUsers, userText } from '@/components/user-picker';
import { type BindingRow, withEveryoneFirst } from '@/lib/page-access-bindings';
import { levelLabel, levelsFor, principalText, principalTypeLabel } from '@/lib/page-access-labels';
import type { HeldPageAccessOperation, PageAccessOutcome, PageAccessRequest } from '@/lib/page-access-operation-store';
import { useAuth } from '@/lib/use-auth';
import { ADMIN_ROLE_LIST_LIMIT, useAdminRoles } from '@/lib/use-admin-access';
import { useMyRoles } from '@/lib/use-my-roles';
import { pageBasename, pagePathToHref } from '@/lib/page-path';
import { isPortalPagePath, usePageAccessAffectedPages, usePageAccessCycle, usePageAccessOperationRunner } from '@/lib/use-page-access';
import { memberDirectorySource } from '@/lib/user-picker-sources';
import { PageAccessOperationRecovery } from './page-access-operation-recovery';

type Row = BindingRow;

/**
 * An edit and the state it was started from, fixed together: an install carries the inherited source it
 * compares against, a replacement the own revision. A later read never moves either.
 */
type Draft = { kind: 'install'; rows: Row[]; source: PageAccessInheritedSource } | { kind: 'replace'; rows: Row[]; expectedRevision: string };

/** A removal under review: the current own revision and the inherited policy it lands on, captured together. */
type Removal = { expectedRevision: string; preview: PageAccessInheritedPolicy };

/** A refusal that asked for a destructive confirmation, bound to the exact request, digest and reason it named. */
type Confirmation = { request: PageAccessRequest; digest: string; reason: DestructiveReason };

type NoticeKind = 'saved' | 'stale' | 'forbidden' | 'not-found' | 'model-required' | 'root-follows-default' | 'held' | 'blocked';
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
};

const inheritedFromText = (from: PageAccessInheritedFrom | null): string | null => {
  if (!from) return null;
  if (from.kind === 'root') return m['edit.page_access.inherited_from_root']();
  return from.path === null ? m['edit.page_access.inherited_from_hidden']() : m['edit.page_access.inherited_from_page']({ path: from.path });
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
const CONFIRMATION_FIELDS = new Set(['confirmDestructive', 'confirmationDigest', 'confirmationReason']);
const unconfirmed = (request: PageAccessRequest): PageAccessRequest =>
  ({ method: request.method, body: Object.fromEntries(Object.entries(request.body).filter(([key]) => !CONFIRMATION_FIELDS.has(key))) }) as PageAccessRequest;

const confirmed = (confirmation: Confirmation): PageAccessRequest =>
  ({
    method: confirmation.request.method,
    body: { ...confirmation.request.body, confirmDestructive: true, confirmationDigest: confirmation.digest, confirmationReason: confirmation.reason },
  }) as PageAccessRequest;

interface PagePermissionPanelProps {
  pageId: string | null;
  pagePath: string;
  open: boolean;
}

/**
 * A Page's access, shown outside the Page content: what the reader may do and where the settings come from, and —
 * for a manager under model authority — the policy and its edits. Each open reads afresh (Q-3); a sent change is
 * held by the client store until its result is final (Q-4), so closing this panel never loses it.
 */
export function PagePermissionPanel({ pageId, pagePath, open }: PagePermissionPanelProps) {
  const { user } = useAuth();
  const actorId = user?.id ?? null;
  const { cycle, reload } = usePageAccessCycle(pageId, open);
  const runner = usePageAccessOperationRunner({ actorId, pageId, pagePath });

  const [draft, setDraft] = useState<Draft | null>(null);
  const [removal, setRemoval] = useState<Removal | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [bindingErrors, setBindingErrors] = useState<{ index: number; code: string }[]>([]);
  const [sending, setSending] = useState(false);

  const discardLocal = () => {
    setDraft(null);
    setRemoval(null);
    setConfirmation(null);
    setBindingErrors([]);
  };

  const ready = cycle.status === 'ready' ? cycle : null;
  const modelSummary = ready?.summary.authorityMode === 'model' ? ready.summary : null;
  const policy = modelSummary?.canManage ? (ready?.policy ?? null) : null;
  const manageable = policy !== null;
  const portal = isPortalPagePath(pagePath);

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
    setSending(true);
    setBindingErrors([]);
    try {
      const result = await runner.run(request);
      if (result.kind === 'blocked') {
        setNotice({ kind: 'blocked' });
        return;
      }
      await followUp(request, result.outcome);
    } finally {
      setSending(false);
    }
  };

  /** What an answer leads to, from a first send or from a status check that resent it. */
  const followUp = async (request: PageAccessRequest, outcome: PageAccessOutcome): Promise<void> => {
    if (outcome.kind === 'succeeded') {
      discardLocal();
      setNotice({ kind: 'saved' });
      reload();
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
        const digest = outcome.details?.digest;
        const reason = outcome.details?.reason as DestructiveReason | undefined;
        if (digest && reason) {
          setConfirmation({ request: unconfirmed(request), digest, reason });
          return;
        }
        // A replayed refusal names no digest: read again, then ask anew under a new key.
        reload();
        await send(unconfirmed(request));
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

  const onRecheckOutcome = (entry: HeldPageAccessOperation, outcome: PageAccessOutcome) => {
    void followUp({ method: entry.method, body: entry.body } as PageAccessRequest, outcome);
  };

  /** C-3: a stale edit is never re-sent with a fresh source; the caller reads the latest and edits again. */
  const reviewLatest = () => {
    discardLocal();
    setNotice(null);
    reload();
  };

  const recovery = <PageAccessOperationRecovery actorId={actorId} pageId={pageId} onRecheckOutcome={onRecheckOutcome} />;

  if (pageId === null) {
    return <p className="text-muted-foreground text-sm">{m['edit.page_access.unsaved']()}</p>;
  }

  return (
    <div className="space-y-4" data-testid="page-permission-panel">
      {recovery}
      {notice && <NoticeLine notice={notice} onReview={reviewLatest} />}
      {(cycle.status === 'loading' || cycle.status === 'idle') && <LoadingSpinner message={m['edit.page_access.loading']()} />}
      {cycle.status === 'error' && (
        <div className="space-y-1 text-sm" role="alert">
          <p>{cycle.error.status === 404 ? m['edit.page_access.not_found']() : m['edit.page_access.load_failed']()}</p>
          {/* C-4: a Page whose settings cannot be verified is repaired by an operator; nothing here repairs it. */}
          {cycle.error.status === 404 && <RecoveryGuidance admin={user?.admin === true} />}
        </div>
      )}
      {modelSummary && (
        <div className="space-y-1 text-sm" data-testid="page-access-summary">
          <p>{m['edit.page_access.your_level']({ level: levelLabel(modelSummary.effectiveLevel) })}</p>
          {modelSummary.ownPolicyAllowed ? (
            <>
              <p>
                {modelSummary.policyState !== 'explicit'
                  ? m['edit.page_access.state_inherited']()
                  : portal
                    ? m['edit.page_access.state_explicit_portal']()
                    : m['edit.page_access.state_explicit']()}
              </p>
              {modelSummary.inheritedFrom && <p>{inheritedFromText(modelSummary.inheritedFrom)}</p>}
            </>
          ) : (
            <>
              <p>{m['edit.page_access.root_follows_default']()}</p>
              {user?.admin === true && (
                <Link href="/admin/access" className="underline">
                  {m['edit.page_access.root_edit_default']()}
                </Link>
              )}
            </>
          )}
        </div>
      )}
      {modelSummary?.canManage && ready?.policyError && (
        <p className="text-sm" role="alert">
          {ready.policyError.status === 404 ? m['edit.page_access.not_found']() : m['edit.page_access.load_failed']()}
        </p>
      )}

      {modelSummary && policy && portal && <AffectedPages pageId={pageId} />}

      {modelSummary && policy && (
        <PolicyEditor
          policy={policy}
          ownPolicyAllowed={modelSummary.ownPolicyAllowed}
          portal={portal}
          draft={draft}
          removal={removal}
          bindingErrors={bindingErrors}
          locked={sending || runner.isHolding || notice?.kind === 'stale'}
          onDraft={(next) => {
            setDraft(next);
            setConfirmation(null);
          }}
          onRemoval={(next) => {
            setRemoval(next);
            setConfirmation(null);
          }}
          onSave={() => draft && void send(requestOf(draft))}
          onRemove={() => removal && void send(removalRequestOf(removal))}
        />
      )}

      <AlertDialog open={confirmation !== null} onOpenChange={(next) => !next && setConfirmation(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{m['edit.page_access.confirm_title']()}</AlertDialogTitle>
            <AlertDialogDescription>{m['edit.page_access.confirm_body']()}</AlertDialogDescription>
          </AlertDialogHeader>
          <RecoveryGuidance admin={user?.admin === true} />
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
              {m['edit.page_access.confirm_apply']()}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * A portal's reach: the Pages below it that follow its policy, and apart from them the deeper Pages that keep their
 * own. Mounted only while a cycle holds the policy, so every open and every reload reads the region anew.
 */
function AffectedPages({ pageId }: { pageId: string }) {
  const query = usePageAccessAffectedPages(pageId, { enabled: true });
  if (query.isPending) return <LoadingSpinner message={m['common.loading']()} />;
  if (query.isError) {
    return (
      <p className="text-sm" role="alert">
        {m['edit.page_access.affected_load_failed']()}
      </p>
    );
  }
  const { affected, ownPolicy, truncated } = query.data;
  return (
    <section className="space-y-3 text-sm" data-testid="page-access-affected">
      {affected.total === 0 ? (
        <p className="text-muted-foreground">{m['edit.page_access.affected_none']()}</p>
      ) : (
        <AffectedGroup title={m['edit.page_access.affected_title']({ count: affected.total })} group={affected} testId="page-access-affected-pages" />
      )}
      {ownPolicy.total > 0 && (
        <AffectedGroup
          title={m['edit.page_access.own_policy_title']({ count: ownPolicy.total })}
          note={m['edit.page_access.own_policy_note']()}
          group={ownPolicy}
          testId="page-access-own-policy-pages"
        />
      )}
      {truncated && <p className="text-muted-foreground text-xs">{m['edit.page_access.affected_truncated']()}</p>}
    </section>
  );
}

function AffectedGroup({ title, note, group, testId }: { title: string; note?: string; group: PageAccessAffectedGroup; testId: string }) {
  const more = group.total - group.hiddenCount - group.pages.length;
  return (
    <div className="space-y-1" data-testid={testId}>
      <p className="font-medium">{title}</p>
      {note && <p className="text-muted-foreground text-xs">{note}</p>}
      {group.pages.length > 0 && (
        <ul className="divide-y rounded-md border">
          {group.pages.map((page) => (
            <li key={page.pageId} className="min-w-0 px-3 py-1.5">
              <Link href={pagePathToHref(page.path)} className="block truncate hover:underline">
                <span className="font-medium">{pageBasename(page.path) || page.path}</span>
                <span className="text-muted-foreground ml-2 text-xs">{page.path}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {more > 0 && <p className="text-muted-foreground text-xs">{m['edit.page_access.affected_more']({ count: more })}</p>}
      {group.hiddenCount > 0 && <p className="text-muted-foreground text-xs">{m['edit.page_access.affected_hidden']({ count: group.hiddenCount })}</p>}
    </div>
  );
}

/** C-4: who repairs a Page nobody can manage — the operator, through the recovery listing. No repair action is promised. */
function RecoveryGuidance({ admin }: { admin: boolean }) {
  return (
    <div className="space-y-1">
      <p className="text-muted-foreground text-sm">{m['edit.page_access.confirm_contact_admin']()}</p>
      {admin && (
        <Link href="/admin/access" className="text-sm underline">
          {m['edit.page_access.confirm_admin_link']()}
        </Link>
      )}
    </div>
  );
}

function NoticeLine({ notice, onReview }: { notice: Notice; onReview: () => void }) {
  const text = notice.kind === 'failed' ? m['edit.page_access.failed']({ code: notice.code }) : NOTICE_TEXT[notice.kind]();
  return (
    <div className="space-y-2 text-sm" role={notice.kind === 'saved' ? 'status' : 'alert'}>
      <p>{text}</p>
      {notice.kind === 'stale' && (
        <Button type="button" size="sm" variant="outline" onClick={onReview}>
          {m['edit.page_access.reload']()}
        </Button>
      )}
    </div>
  );
}

interface PolicyEditorProps {
  policy: PageAccessPolicy;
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

function PolicyEditor({ policy, ownPolicyAllowed, portal, draft, removal, bindingErrors, locked, onDraft, onRemoval, onSave, onRemove }: PolicyEditorProps) {
  const everyoneRoleId = policy.everyoneRoleId;
  // The policy read names every user it binds; users picked since are found through the member directory every signed-in user reads.
  const knownUsers = useKnownUsers(policy.userNames);
  const bindableRoles = useBindableRoles(draft !== null);
  const startingRows = useMemo(() => withEveryoneAtNone(policy.bindings, everyoneRoleId), [policy.bindings, everyoneRoleId]);

  if (removal) {
    return (
      <section className="space-y-3" aria-label={m['edit.page_access.revert_preview_title']()} data-testid="page-access-removal-preview">
        <p className="text-sm font-medium">{m['edit.page_access.revert_preview_title']()}</p>
        <p className="text-sm">{inheritedFromText(removal.preview.inheritedFrom)}</p>
        <BindingList
          rows={withEveryoneAtNone(removal.preview.bindings, everyoneRoleId)}
          everyoneRoleId={everyoneRoleId}
          roleNames={policy.roleNames}
          resolveUser={knownUsers.resolve}
        />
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
        <BindingList rows={startingRows} everyoneRoleId={everyoneRoleId} roleNames={policy.roleNames} resolveUser={knownUsers.resolve} />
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
  const listedUserIds = new Set(rows.filter((row) => row.principalType === 'user').map((row) => row.principalId));
  const listedRoleIds = new Set(rows.filter((row) => row.principalType === 'role').map((row) => row.principalId));

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      {rows.map((row, index) => {
        if (row.principalType === 'linkClaimant') return null;
        const isEveryone = index === 0;
        const levels = isEveryone ? EVERYONE_LEVELS : levelsFor(row.principalType);
        const error = errorFor(index);
        return (
          <div key={`${index}-${row.principalType}`} className="space-y-1" data-testid="page-access-row">
            {/* Narrow: type, level and remove on one line, the target under them. Wider: one line in that order. */}
            <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[7rem_minmax(0,1fr)_7rem_auto]">
              <OptionSelect
                label={m['edit.page_access.principal_type']()}
                value={row.principalType}
                disabled={isEveryone}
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
                {isEveryone ? (
                  <FixedCell>{m['edit.page_access.principal_everyone']()}</FixedCell>
                ) : row.principalType === 'user' ? (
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
              {isEveryone ? <RemoveColumnSpacer /> : <RemoveRowButton onClick={() => setRows(rows.filter((_, i) => i !== index))} />}
            </div>
            {error && <p className="text-destructive text-xs">{m['edit.page_access.binding_error']({ code: error.code })}</p>}
          </div>
        );
      })}

      <div className="space-y-1">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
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
        {linkIndex >= 0 && (
          <>
            <OptionSelect
              label={m['edit.page_access.principal_link_holder']()}
              className="w-fit"
              value={rows[linkIndex].level}
              options={levelOptions(levelsFor('linkClaimant'), rows[linkIndex].level)}
              onChange={(level) => update(linkIndex, { level })}
            />
            {linkError && <p className="text-destructive text-xs">{m['edit.page_access.binding_error']({ code: linkError.code })}</p>}
          </>
        )}
      </div>

      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => setRows([...rows, { principalType: 'role', principalId: '', level: 'read' }])}>
            {m['edit.page_access.add_role']()}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setRows([...rows, { principalType: 'user', principalId: '', level: 'read' }])}>
            {m['edit.page_access.add_user']()}
          </Button>
        </div>
        <div className="flex flex-col items-end gap-1">
          <Button type="submit" size="sm" disabled={locked || empty}>
            {m['edit.page_access.save']()}
          </Button>
          <DiscardLink onClick={() => onDraft(null)}>{m['edit.page_access.discard']()}</DiscardLink>
        </div>
      </div>
      {empty && <p className="text-muted-foreground text-xs">{m['edit.page_access.empty_policy_note']()}</p>}
    </form>
  );
}

function BindingList({
  rows,
  everyoneRoleId,
  roleNames,
  resolveUser,
}: {
  rows: readonly Row[];
  everyoneRoleId: string;
  roleNames: Readonly<Record<string, string>>;
  resolveUser: (id: string) => ResolvedUser;
}) {
  return (
    <ul className="divide-y rounded-md border text-sm" data-testid="page-access-bindings">
      {rows.map((binding) => (
        <li key={`${binding.principalType}:${binding.principalId}`} className="flex justify-between gap-2 px-3 py-1.5">
          <span className="truncate">
            {binding.principalType === 'user'
              ? `${principalTypeLabel('user')} ${userText(resolveUser(binding.principalId), binding.principalId)}`
              : principalText(binding, everyoneRoleId, roleNames)}
          </span>
          <span>{levelLabel(binding.level)}</span>
        </li>
      ))}
    </ul>
  );
}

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
    ? (all.data?.items ?? []).filter((role) => role.membership !== 'implicit-all').map((role) => ({ id: role.id, name: role.displayName }))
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
