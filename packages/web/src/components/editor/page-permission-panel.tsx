'use client';

import type {
  DestructiveReason,
  PageAccessBinding,
  PageAccessInheritedFrom,
  PageAccessInheritedPolicy,
  PageAccessInheritedSource,
  PageAccessPolicy,
} from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { X } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useMemo, useState } from 'react';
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
import { type ResolvedUser, UserPicker, useKnownUsers, userText } from '@/components/user-picker';
import { levelLabel, levelsFor, principalText, principalTypeLabel } from '@/lib/page-access-labels';
import type { HeldPageAccessOperation, PageAccessOutcome, PageAccessRequest } from '@/lib/page-access-operation-store';
import { useAuth } from '@/lib/use-auth';
import { useMyRoles } from '@/lib/use-my-roles';
import { usePageAccessCycle, usePageAccessOperationRunner } from '@/lib/use-page-access';
import { memberDirectorySource } from '@/lib/user-picker-sources';
import { cn } from '@/lib/utils';
import { PageAccessOperationRecovery } from './page-access-operation-recovery';

type Row = { principalType: string; principalId: string; level: string };

/**
 * An edit and the state it was started from, fixed together: an install carries the inherited source it
 * compares against, a replacement the own revision. A later read never moves either.
 */
type Draft = { kind: 'install'; rows: Row[]; source: PageAccessInheritedSource } | { kind: 'replace'; rows: Row[]; expectedRevision: string };

/** A removal under review: the current own revision and the inherited policy it lands on, captured together. */
type Removal = { expectedRevision: string; preview: PageAccessInheritedPolicy };

/** A refusal that asked for a destructive confirmation, bound to the exact request, digest and reason it named. */
type Confirmation = { request: PageAccessRequest; digest: string; reason: DestructiveReason };

type Notice =
  | { kind: 'saved' | 'stale' | 'forbidden' | 'not-found' | 'model-required' | 'root-follows-default' | 'held' | 'blocked' }
  | { kind: 'failed'; code: string };

const inheritedFromText = (from: PageAccessInheritedFrom | null): string | null => {
  if (!from) return null;
  if (from.kind === 'root') return m['edit.page_access.inherited_from_root']();
  return from.path === null ? m['edit.page_access.inherited_from_hidden']() : m['edit.page_access.inherited_from_page']({ path: from.path });
};

/**
 * The bindings with everyone first. A policy that leaves everyone out shows it at `none`: a Role at `none` takes no
 * part in a policy, which is how the API stores it (it refuses a Role binding at `none`).
 */
const withEveryoneFirst = <T extends Row>(bindings: readonly T[], everyoneRoleId: string, missing: T): T[] => {
  const isEveryone = (b: T) => b.principalType === 'role' && b.principalId === everyoneRoleId;
  return [bindings.find(isEveryone) ?? missing, ...bindings.filter((b) => !isEveryone(b))].map((b) => ({ ...b }));
};
const everyoneAtNone = (everyoneRoleId: string): PageAccessBinding => ({ principalType: 'role', principalId: everyoneRoleId, level: 'none' });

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

  const manageable = cycle.status === 'ready' && cycle.summary.authorityMode === 'model' && cycle.summary.canManage && cycle.policy !== null;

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
      case 'PAGE_NOT_FOUND':
        discardLocal();
        setNotice({ kind: 'not-found' });
        reload();
        return;
      case 'PAGE_NOT_GRANTED':
        discardLocal();
        setNotice({ kind: 'forbidden' });
        reload();
        return;
      case 'POLICY_MODEL_REQUIRED':
        discardLocal();
        setNotice({ kind: 'model-required' });
        reload();
        return;
      case 'ROOT_PAGE_FOLLOWS_DEFAULT':
        discardLocal();
        setNotice({ kind: 'root-follows-default' });
        reload();
        return;
      default:
        setNotice({ kind: 'failed', code: outcome.code });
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
      {cycle.status === 'ready' && cycle.summary.authorityMode === 'model' && (
        <div className="space-y-1 text-sm" data-testid="page-access-summary">
          <p>{m['edit.page_access.your_level']({ level: levelLabel(cycle.summary.effectiveLevel) })}</p>
          {cycle.summary.ownPolicyAllowed ? (
            <>
              <p>{cycle.summary.policyState === 'explicit' ? m['edit.page_access.state_explicit']() : m['edit.page_access.state_inherited']()}</p>
              {cycle.summary.inheritedFrom && <p>{inheritedFromText(cycle.summary.inheritedFrom)}</p>}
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
      {cycle.status === 'ready' && cycle.summary.authorityMode === 'model' && cycle.summary.canManage && cycle.policyError && (
        <p className="text-sm" role="alert">
          {cycle.policyError.status === 404 ? m['edit.page_access.not_found']() : m['edit.page_access.load_failed']()}
        </p>
      )}

      {manageable && cycle.status === 'ready' && cycle.policy && (
        <PolicyEditor
          policy={cycle.policy}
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
  const text = (() => {
    switch (notice.kind) {
      case 'saved':
        return m['edit.page_access.saved']();
      case 'stale':
        return m['edit.page_access.stale']();
      case 'forbidden':
        return m['edit.page_access.forbidden']();
      case 'not-found':
        return m['edit.page_access.not_found']();
      case 'model-required':
        return m['edit.page_access.model_required']();
      case 'root-follows-default':
        return m['edit.page_access.root_refused']();
      case 'held':
        return m['edit.page_access.held_pending']();
      case 'blocked':
        return m['edit.page_access.held_blocked']();
      case 'failed':
        return m['edit.page_access.failed']({ code: notice.code });
    }
  })();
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
  draft: Draft | null;
  removal: Removal | null;
  bindingErrors: { index: number; code: string }[];
  locked: boolean;
  onDraft: (draft: Draft | null) => void;
  onRemoval: (removal: Removal | null) => void;
  onSave: () => void;
  onRemove: () => void;
}

const userIdsOf = (bindings: readonly PageAccessBinding[]): string[] =>
  bindings.filter((binding) => binding.principalType === 'user').map((binding) => binding.principalId);

function PolicyEditor({ policy, draft, removal, bindingErrors, locked, onDraft, onRemoval, onSave, onRemove }: PolicyEditorProps) {
  const everyoneRoleId = policy.everyoneRoleId;
  // Page managers are not administrators: users are found and named through the member directory every signed-in user reads.
  const storedUserIds = useMemo(() => [...userIdsOf(policy.bindings), ...userIdsOf(policy.inheritedPolicy?.bindings ?? [])], [policy]);
  const knownUsers = useKnownUsers(memberDirectorySource, storedUserIds);
  // A manager binds a Role by name from the Roles they belong to; a bound Role they do not belong to keeps its row.
  const myRoles = useMyRoles({ enabled: draft !== null });

  if (removal) {
    return (
      <section className="space-y-3" aria-label={m['edit.page_access.revert_preview_title']()} data-testid="page-access-removal-preview">
        <p className="text-sm font-medium">{m['edit.page_access.revert_preview_title']()}</p>
        <p className="text-sm">{inheritedFromText(removal.preview.inheritedFrom)}</p>
        <BindingList bindings={removal.preview.bindings} everyoneRoleId={everyoneRoleId} roleNames={policy.roleNames} resolveUser={knownUsers.resolve} />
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
        <BindingList bindings={policy.bindings} everyoneRoleId={everyoneRoleId} roleNames={policy.roleNames} resolveUser={knownUsers.resolve} />
        <div className="flex flex-wrap gap-2">
          {policy.policyState === 'inherited' ? (
            policy.ownPolicyAllowed && (
              <Button
                type="button"
                size="sm"
                disabled={locked}
                onClick={() =>
                  onDraft({
                    kind: 'install',
                    rows: withEveryoneFirst<Row>(policy.bindings, everyoneRoleId, everyoneAtNone(everyoneRoleId)),
                    source: { policyId: policy.policyId, headRevision: policy.headRevision },
                  })
                }
              >
                {m['edit.page_access.create_own']()}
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
                    rows: withEveryoneFirst<Row>(policy.bindings, everyoneRoleId, everyoneAtNone(everyoneRoleId)),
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
              <select
                aria-label={m['edit.page_access.principal_type']()}
                className={SELECT_CLASS}
                value={row.principalType}
                disabled={isEveryone}
                onChange={(e) =>
                  update(index, {
                    principalType: e.target.value,
                    principalId: '',
                    level: e.target.value === 'role' && row.level === 'none' ? 'read' : row.level,
                  })
                }
              >
                <option value="role">{principalTypeLabel('role')}</option>
                <option value="user">{principalTypeLabel('user')}</option>
              </select>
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
                    myRoles={myRoles}
                    boundNames={policy.roleNames}
                    takenIds={listedRoleIds}
                    everyoneRoleId={everyoneRoleId}
                    onChange={(principalId) => update(index, { principalId })}
                  />
                )}
              </div>
              <select
                aria-label={m['edit.page_access.level']()}
                className={SELECT_CLASS}
                value={row.level}
                onChange={(e) => update(index, { level: e.target.value })}
              >
                {levels.map((level) => (
                  <option key={level} value={level}>
                    {levelLabel(level)}
                  </option>
                ))}
              </select>
              {isEveryone ? (
                // Holds the remove column's width so every row lines up.
                <span className="size-9" aria-hidden />
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={m['edit.page_access.remove_row']()}
                  title={m['edit.page_access.remove_row']()}
                  className="text-muted-foreground hover:text-foreground"
                  onClick={() => setRows(rows.filter((_, i) => i !== index))}
                >
                  <X />
                </Button>
              )}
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
            <select
              aria-label={m['edit.page_access.principal_link_holder']()}
              className={cn(SELECT_CLASS, 'w-auto')}
              value={rows[linkIndex].level}
              onChange={(e) => update(linkIndex, { level: e.target.value })}
            >
              {levelsFor('linkClaimant').map((level) => (
                <option key={level} value={level}>
                  {levelLabel(level)}
                </option>
              ))}
            </select>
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
  bindings,
  everyoneRoleId,
  roleNames,
  resolveUser,
}: {
  bindings: readonly PageAccessBinding[];
  everyoneRoleId: string;
  roleNames: Readonly<Record<string, string>>;
  resolveUser: (id: string) => ResolvedUser;
}) {
  return (
    <ul className="divide-y rounded-md border text-sm" data-testid="page-access-bindings">
      {withEveryoneFirst(bindings, everyoneRoleId, everyoneAtNone(everyoneRoleId)).map((binding) => (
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

const SELECT_CLASS = 'border-input h-9 w-full min-w-0 rounded-md border bg-transparent px-2 text-sm shadow-xs disabled:opacity-70';

/** A cell that shows a target which cannot be changed here, as tall as the controls beside it. */
function FixedCell({ children, muted = false }: { children: ReactNode; muted?: boolean }) {
  return (
    <span
      className={cn('border-input bg-muted/40 flex h-9 min-w-0 items-center rounded-md border px-3 text-sm', muted && 'text-muted-foreground')}
      data-testid="page-access-fixed-target"
    >
      <span className="truncate">{children}</span>
    </span>
  );
}

/** A small text link under the button it backs out of. */
function DiscardLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="text-muted-foreground hover:text-foreground cursor-pointer text-xs underline-offset-4 hover:underline" onClick={onClick}>
      {children}
    </button>
  );
}

/**
 * A Role row's target. A new row, or one bound to a Role the user belongs to, chooses among the user's own Roles
 * by name. A bound Role the user does not belong to stays as it is, shown by the name the policy read gave it, or
 * as an unknown Role when it has none (inactive or deleted); its level can still be changed and the row removed.
 */
function RoleTarget({
  value,
  myRoles,
  boundNames,
  takenIds,
  everyoneRoleId,
  onChange,
}: {
  value: string;
  myRoles: ReturnType<typeof useMyRoles>;
  boundNames: Readonly<Record<string, string>>;
  takenIds: ReadonlySet<string>;
  everyoneRoleId: string;
  onChange: (roleId: string) => void;
}) {
  const own = (myRoles.data ?? []).filter((role) => role.id !== everyoneRoleId);
  const isOwn = own.some((role) => role.id === value);
  if (value !== '' && !isOwn && !myRoles.isPending) {
    const name = boundNames[value];
    return <FixedCell muted={name === undefined}>{name ?? m['edit.page_access.role_unknown']({ id: value })}</FixedCell>;
  }
  const placeholder = myRoles.isPending
    ? m['common.loading']()
    : myRoles.isError
      ? m['edit.page_access.own_roles_failed']()
      : own.length === 0
        ? m['edit.page_access.no_own_roles']()
        : m['edit.page_access.role_placeholder']();
  return (
    <select
      aria-label={m['edit.page_access.principal_id']()}
      className={cn(SELECT_CLASS, value === '' && 'text-muted-foreground')}
      value={value}
      disabled={myRoles.isPending}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="" disabled>
        {placeholder}
      </option>
      {own.map((role) => (
        <option key={role.id} value={role.id} disabled={role.id !== value && takenIds.has(role.id)}>
          {role.name}
        </option>
      ))}
    </select>
  );
}
