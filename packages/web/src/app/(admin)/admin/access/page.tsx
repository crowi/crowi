'use client';

import type {
  AuthorizationAuditEvent,
  AuthorizationSweepReport,
  DestructiveReason,
  RecoveryAction,
  RecoveryRepairResult,
  RecoveryReport,
  Role,
  RootPolicy,
} from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { useMemo, useState } from 'react';
import { AdminOperationPanel } from '@/components/admin/admin-operation-status';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ErrorAlert } from '@/components/ui/error-alert';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { UserPicker, useKnownUsers } from '@/components/user-picker';
import { levelLabel, levelsFor, principalTypeLabel } from '@/lib/page-access-labels';
import {
  type AdminAuthorizationRequest,
  type AdminMutationOutcome,
  useAdminAuditEvents,
  useAdminOperationRunner,
  useAdminRecovery,
  useAdminRoles,
  useAdminRootPolicy,
  useAdminSweep,
  useRecoveryRepairResult,
  useResumeRecoveryRepair,
} from '@/lib/use-admin-access';
import { useAppInfo } from '@/lib/use-app-info';
import { adminUserSource } from '@/lib/user-picker-sources';

type BindingRow = { principalType: string; principalId: string; level: string };
/** An edit of the root: the rows being edited and the head revision they were read from, kept together until published or discarded. */
type Draft = { rows: BindingRow[]; baseRevision: string | null };
type Confirmation = { digest: string; reason: DestructiveReason; bindings: BindingRow[]; baseRevision: string | null } | null;

const PRINCIPAL_TYPES = ['role', 'user', 'linkClaimant'] as const;
/** The API's page-size ceiling: one read lists every Role a wiki of this size has. */
const ROLE_LIST_LIMIT = 200;
const ALL_ROLES = '__all__';

/** Every Role by id, with the everyone Role under the name readers see for it. Empty until the list loads or when it fails. */
function useRoleNames(): { roles: Role[]; nameOf: (id: string) => string | null } {
  const { data } = useAdminRoles({ limit: ROLE_LIST_LIMIT });
  const roles = data?.items ?? [];
  const names = new Map(
    roles.map((role) => [role.id, role.membership === 'implicit-all' ? m['edit.page_access.principal_everyone']() : role.displayName] as const),
  );
  return { roles, nameOf: (id) => names.get(id) ?? null };
}

/**
 * /admin/access
 *
 * The wiki-wide default permissions, the administrators' history of permission changes, and the permission data
 * that needs an administrator, with the explicit sweep. Repairs run only from the maintenance CLI, so the last
 * section shows the command to run and retries only the notifications a repair still owes.
 */
export default function AdminAccessPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{m['admin.nav_access']()}</h1>
        <p className="text-muted-foreground mt-1 text-sm">{m['admin.access.lead']()}</p>
      </div>
      <RootPolicySection />
      <AuditSection />
      <RecoverySection />
    </div>
  );
}

function RootPolicySection() {
  const root = useAdminRootPolicy();
  const runner = useAdminOperationRunner();
  const { data: appInfo } = useAppInfo();
  const roleNames = useRoleNames();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation>(null);

  const current: RootPolicy | undefined = root.data;
  // An unedited form shows the current root and publishes over its revision; an edit keeps the revision it started
  // from, so a change another administrator published meanwhile is refused as stale instead of being overwritten.
  const rows: BindingRow[] = draft?.rows ?? (current ? withEveryoneFirst(current.health === 'healthy' ? current.bindings : [], current.everyoneRoleId) : []);
  const baseRevision: string | null = draft ? draft.baseRevision : (current?.headRevision ?? null);
  const storedUserIds = useMemo(
    () => (current?.health === 'healthy' ? current.bindings.filter((b) => b.principalType === 'user').map((b) => b.principalId) : []),
    [current],
  );
  const knownUsers = useKnownUsers(adminUserSource, storedUserIds);
  const everyoneRequired =
    runner.outcome?.kind === 'failed' && (runner.outcome.details?.bindingErrors ?? []).some((error) => error.code === 'everyone-required');
  const listedUserIds = new Set(rows.filter((row) => row.principalType === 'user').map((row) => row.principalId));
  const edit = (next: BindingRow[]) => setDraft({ rows: next, baseRevision });

  const askForConfirmation = (bindings: BindingRow[], expectedRevision: string | null, outcome: AdminMutationOutcome): boolean => {
    if (outcome.kind !== 'failed' || outcome.code !== 'DESTRUCTIVE_CONFIRMATION_REQUIRED' || !outcome.details?.digest || !outcome.details.reason) return false;
    setConfirmation({ digest: outcome.details.digest, reason: outcome.details.reason as DestructiveReason, bindings, baseRevision: expectedRevision });
    return true;
  };

  const publish = (
    bindings: BindingRow[],
    expectedRevision: string | null,
    extra: { confirmDestructive?: boolean; confirmationDigest?: string; confirmationReason?: DestructiveReason } = {},
  ) => runner.run({ kind: 'root-policy.replace', body: { expectedRevision, bindings, ...extra } });

  /** What an answer to a root edit leads to, whether it came from a first send or from a status check that resent it. */
  const followUp = async (bindings: BindingRow[], expectedRevision: string | null, outcome: AdminMutationOutcome) => {
    if (askForConfirmation(bindings, expectedRevision, outcome)) return;
    if (outcome.kind === 'failed' && outcome.code === 'DESTRUCTIVE_CONFIRMATION_REQUIRED') {
      // A replayed refusal carries no digest: re-read the root, then send the same edit unconfirmed under a new key to learn it.
      await root.refetch();
      askForConfirmation(bindings, expectedRevision, await publish(bindings, expectedRevision));
      return;
    }
    if (outcome.kind === 'succeeded') setDraft(null);
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setConfirmation(null);
    const bindings = rows;
    const expectedRevision = baseRevision;
    await followUp(bindings, expectedRevision, await publish(bindings, expectedRevision));
  };

  const followUpRecheck = async (request: AdminAuthorizationRequest, outcome: AdminMutationOutcome) => {
    if (request.kind !== 'root-policy.replace') return;
    await followUp(request.body.bindings, request.body.expectedRevision, outcome);
  };

  const confirm = async () => {
    if (!confirmation) return;
    const { bindings, digest, reason, baseRevision: expectedRevision } = confirmation;
    setConfirmation(null);
    const outcome = await publish(bindings, expectedRevision, { confirmDestructive: true, confirmationDigest: digest, confirmationReason: reason });
    if (!askForConfirmation(bindings, expectedRevision, outcome) && outcome.kind === 'succeeded') setDraft(null);
  };

  const update = (index: number, patch: Partial<BindingRow>) => edit(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const changeType = (index: number, principalType: string) => {
    const row = rows[index];
    const level = levelsFor(principalType).includes(row.level) ? row.level : 'read';
    update(index, { principalType, principalId: principalType === 'linkClaimant' ? '*' : '', level });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>{m['admin.access.root_heading']()}</CardTitle>
        <CardDescription>{m['admin.access.root_lead']()}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* The root is editable before the cutover so it can be prepared; it only starts deciding access after it. */}
        {appInfo?.authorityMode === 'legacy' && <p className="text-muted-foreground text-sm">{m['admin.access.root_legacy_note']()}</p>}
        <AdminOperationPanel runner={runner} onRecheckOutcome={followUpRecheck} />
        {root.isLoading && <LoadingSpinner />}
        {root.error && <ErrorAlert message={root.error instanceof Error ? root.error.message : m['admin.access.failed_to_load']()} />}
        {current?.health === 'unhealthy' && (
          <Alert variant="destructive" data-testid="root-policy-unreadable">
            <AlertDescription>{m['admin.access.root_unreadable']()}</AlertDescription>
          </Alert>
        )}

        {everyoneRequired && (
          <Alert variant="destructive">
            <AlertDescription>{m['admin.access.everyone_required']()}</AlertDescription>
          </Alert>
        )}

        {current && (
          <form onSubmit={save} className="space-y-3">
            {rows.map((row, index) =>
              index === 0 ? (
                <div key="everyone" className="grid gap-2 sm:grid-cols-[10rem_minmax(0,1fr)_9rem_auto]" data-testid="root-policy-row">
                  <FixedCell>{principalTypeLabel('role')}</FixedCell>
                  <FixedCell>{m['edit.page_access.principal_everyone']()}</FixedCell>
                  <LevelSelect levels={levelsFor('role')} value={row.level} onChange={(level) => update(index, { level })} />
                  {/* Holds the delete column's width so every row lines up. */}
                  <Button type="button" variant="outline" className="invisible" aria-hidden tabIndex={-1} disabled>
                    {m['common.delete']()}
                  </Button>
                </div>
              ) : (
                <div key={`${index}-${row.principalType}`} className="grid gap-2 sm:grid-cols-[10rem_minmax(0,1fr)_9rem_auto]" data-testid="root-policy-row">
                  <Select value={row.principalType} onValueChange={(value) => changeType(index, value)}>
                    <SelectTrigger className="w-full" aria-label={m['admin.access.principal_type']()}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {PRINCIPAL_TYPES.map((type) => (
                        <SelectItem key={type} value={type}>
                          {principalTypeLabel(type)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {row.principalType === 'role' ? (
                    <RolePicker
                      value={row.principalId}
                      roleNames={roleNames}
                      exclude={current?.everyoneRoleId}
                      onChange={(principalId) => update(index, { principalId })}
                    />
                  ) : row.principalType === 'user' ? (
                    <UserPicker
                      source={adminUserSource}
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
                    <span className="text-muted-foreground self-center text-sm">{principalTypeLabel(row.principalType)}</span>
                  )}
                  <LevelSelect levels={levelsFor(row.principalType)} value={row.level} onChange={(level) => update(index, { level })} />
                  <Button type="button" variant="outline" onClick={() => edit(rows.filter((_, i) => i !== index))}>
                    {m['common.delete']()}
                  </Button>
                </div>
              ),
            )}
            <div className="flex flex-wrap items-start justify-between gap-2">
              <Button type="button" variant="outline" onClick={() => edit([...rows, { principalType: 'role', principalId: '', level: 'read' }])}>
                {m['admin.access.add_binding']()}
              </Button>
              <div className="flex flex-col items-end gap-1">
                <Button type="submit" disabled={runner.isPending}>
                  {m['admin.access.save_root']()}
                </Button>
                {draft && (
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-foreground cursor-pointer text-xs underline-offset-4 hover:underline"
                    onClick={() => {
                      setDraft(null);
                      setConfirmation(null);
                    }}
                  >
                    {m['admin.access.discard_draft']()}
                  </button>
                )}
              </div>
            </div>
          </form>
        )}

        {confirmation && (
          <div className="space-y-2 rounded-md border border-destructive p-3 text-sm" role="alertdialog" aria-label={m['admin.access.confirm_heading']()}>
            <p className="font-medium">{m['admin.access.confirm_heading']()}</p>
            <p>{reasonText(confirmation.reason)}</p>
            <div className="flex gap-2">
              <Button type="button" size="sm" variant="destructive" onClick={() => void confirm()}>
                {m['admin.access.confirm_publish']()}
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setConfirmation(null)}>
                {m['common.cancel']()}
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * The rows of the root, with everyone first. The root always binds everyone; one missing from what is stored is shown
 * at read, so saving puts it back.
 */
const withEveryoneFirst = (bindings: readonly BindingRow[], everyoneRoleId: string): BindingRow[] => {
  const isEveryone = (b: BindingRow) => b.principalType === 'role' && b.principalId === everyoneRoleId;
  const everyone = bindings.find(isEveryone) ?? { principalType: 'role', principalId: everyoneRoleId, level: 'read' };
  return [{ ...everyone }, ...bindings.filter((b) => !isEveryone(b)).map((b) => ({ ...b }))];
};

/** A cell of the fixed everyone row, as tall as the controls of the editable rows. */
function FixedCell({ children }: { children: React.ReactNode }) {
  return (
    <span className="border-input bg-muted/40 flex h-9 items-center rounded-md border px-3 text-sm" data-testid="root-policy-fixed-cell">
      {children}
    </span>
  );
}

function LevelSelect({ levels, value, onChange }: { levels: readonly string[]; value: string; onChange: (level: string) => void }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="w-full" aria-label={m['admin.access.level']()}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {withCurrent(levels, value).map((level) => (
          <SelectItem key={level} value={level}>
            {levelLabel(level)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** The offered choices, plus the stored value when it is not one of them, so opening a row never silently changes it. */
const withCurrent = (choices: readonly string[], current: string): readonly string[] =>
  current === '' || choices.includes(current) ? choices : [...choices, current];

/** A Role chosen by name. An id the list does not hold (not loaded, failed, or deleted) stays selectable under its id. */
function RolePicker({
  value,
  roleNames,
  exclude,
  onChange,
}: {
  value: string;
  roleNames: ReturnType<typeof useRoleNames>;
  /** A Role that has its own fixed row and so cannot be picked again. */
  exclude?: string;
  onChange: (roleId: string) => void;
}) {
  const unlisted = value !== '' && roleNames.nameOf(value) === null;
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="w-full" aria-label={m['admin.access.principal_id']()}>
        <SelectValue placeholder={m['admin.access.role_placeholder']()} />
      </SelectTrigger>
      <SelectContent>
        {roleNames.roles
          .filter((role) => role.id !== exclude)
          .map((role) => (
            <SelectItem key={role.id} value={role.id}>
              {roleNames.nameOf(role.id)}
            </SelectItem>
          ))}
        {unlisted && <SelectItem value={value}>{m['admin.access.role_unlisted']({ id: value })}</SelectItem>}
      </SelectContent>
    </Select>
  );
}

const reasonText = (reason: DestructiveReason): string => {
  switch (reason) {
    case 'no-actionable-manager':
      return m['admin.access.reason_no_actionable_manager']();
    case 'predecessor-unreadable':
      return m['admin.access.reason_predecessor_unreadable']();
    case 'root-everyone-lowered':
      return m['admin.access.reason_root_everyone_lowered']();
  }
};

const AUDIT_KIND_LABELS: Record<AuthorizationAuditEvent['kind'], () => string> = {
  'role.create': () => m['admin.access.audit_kind_role_create'](),
  'role.update': () => m['admin.access.audit_kind_role_update'](),
  'role.delete': () => m['admin.access.audit_kind_role_delete'](),
  'membership.add': () => m['admin.access.audit_kind_membership_add'](),
  'membership.remove': () => m['admin.access.audit_kind_membership_remove'](),
  'external-key.set': () => m['admin.access.audit_kind_external_key_set'](),
  'external-key.unset': () => m['admin.access.audit_kind_external_key_unset'](),
  'root-policy.replace': () => m['admin.access.audit_kind_root_policy_replace'](),
  'recovery.repair': () => m['admin.access.audit_kind_recovery_repair'](),
};

const AUDIT_OUTCOME_LABELS: Record<AuthorizationAuditEvent['outcome'], () => string> = {
  succeeded: () => m['admin.access.audit_outcome_succeeded'](),
  failed: () => m['admin.access.audit_outcome_failed'](),
  refused: () => m['admin.access.audit_outcome_refused'](),
};

function AuditSection() {
  const [cursors, setCursors] = useState<string[]>([]);
  const [roleFilter, setRoleFilter] = useState<string | undefined>(undefined);
  const roleNames = useRoleNames();
  const after = cursors[cursors.length - 1];
  const audit = useAdminAuditEvents({ after, roleId: roleFilter });

  return (
    <Card>
      <CardHeader>
        <CardTitle>{m['admin.access.audit_heading']()}</CardTitle>
        <CardDescription>{m['admin.access.audit_lead']()}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="space-y-1">
          <Label htmlFor="audit-role-filter">{m['admin.access.audit_role_filter']()}</Label>
          <Select
            value={roleFilter ?? ALL_ROLES}
            onValueChange={(value) => {
              setCursors([]);
              setRoleFilter(value === ALL_ROLES ? undefined : value);
            }}
          >
            <SelectTrigger id="audit-role-filter" className="w-full sm:w-72">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_ROLES}>{m['admin.access.audit_all_roles']()}</SelectItem>
              {roleNames.roles.map((role) => (
                <SelectItem key={role.id} value={role.id}>
                  {roleNames.nameOf(role.id)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {audit.isLoading && <LoadingSpinner />}
        {audit.error && <ErrorAlert message={audit.error instanceof Error ? audit.error.message : m['admin.access.failed_to_load']()} />}
        {audit.data && audit.data.items.length === 0 && <p className="text-muted-foreground text-sm">{m['admin.access.audit_empty']()}</p>}
        {audit.data && audit.data.items.length > 0 && (
          <ul className="divide-y rounded-md border text-sm" aria-label={m['admin.access.audit_heading']()}>
            {audit.data.items.map((event) => (
              <AuditRow key={event.id} event={event} roleName={event.target.roleId ? roleNames.nameOf(event.target.roleId) : null} />
            ))}
          </ul>
        )}
        <div className="flex gap-2">
          {cursors.length > 0 && (
            <Button type="button" size="sm" variant="outline" onClick={() => setCursors([])}>
              {m['admin.roles.first_page']()}
            </Button>
          )}
          {audit.data?.next && (
            <Button type="button" size="sm" variant="outline" onClick={() => setCursors([...cursors, audit.data?.next as string])}>
              {m['admin.roles.next_page']()}
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function AuditRow({ event, roleName }: { event: AuthorizationAuditEvent; roleName: string | null }) {
  const ids = [event.target.roleId, event.target.userId, event.target.pageId, event.target.policyId, event.target.provider].filter(Boolean);
  return (
    <li className="grid gap-1 px-3 py-2" data-testid="audit-event">
      <span className="flex flex-wrap items-baseline gap-x-2">
        <time dateTime={event.at} className="text-muted-foreground">
          {new Date(event.at).toLocaleString()}
        </time>
        <span className="font-medium">{AUDIT_KIND_LABELS[event.kind]()}</span>
        {roleName && <span>{m['admin.access.audit_target_role']({ name: roleName })}</span>}
        <span className={event.outcome === 'succeeded' ? 'text-muted-foreground' : 'text-destructive'}>{AUDIT_OUTCOME_LABELS[event.outcome]()}</span>
      </span>
      <span className="text-muted-foreground font-mono text-xs break-all">{[m['admin.access.audit_actor']({ id: event.actorId }), ...ids].join(' · ')}</span>
    </li>
  );
}

const CATEGORY_LABELS: Record<keyof RecoveryReport['categories'], () => string> = {
  'dangling-pointer': () => m['admin.access.category_dangling_pointer'](),
  'head-without-rows': () => m['admin.access.category_head_without_rows'](),
  'manager-less': () => m['admin.access.category_manager_less'](),
  'stale-marker': () => m['admin.access.category_stale_marker'](),
  'expired-operation': () => m['admin.access.category_expired_operation'](),
  'marker-value-diverged': () => m['admin.access.category_marker_value_diverged'](),
  'recovery-required-operation': () => m['admin.access.category_recovery_required'](),
  'pending-creation': () => m['admin.access.category_pending_creation'](),
  'held-search-work': () => m['admin.access.category_held_search_work'](),
  'pointer-gate': () => m['admin.access.category_pointer_gate'](),
  'malformed-marker-evidence': () => m['admin.access.category_malformed_marker_evidence'](),
};

const describeRow = (row: Record<string, unknown>): string =>
  Object.entries(row)
    .filter(([key]) => key !== 'repairOwner' && key !== 'repairAvailable' && key !== 'repairActions')
    .map(([key, value]) => `${key}: ${value ?? '-'}`)
    .join(' · ');

/** The maintenance CLI line that runs one action on one row: identifiers only, to be run while every API server is stopped. */
function cliCommandOf(action: RecoveryAction): string {
  if (action.kind === 'resume-repair')
    return `crowi-admin access-repair resume --operation-id ${action.repairOperationId ?? '<id>'} --maintenance --confirm-quiesced`;
  if (action.kind === 'search-work-repair') return 'crowi-admin rebuild search-work --repair --drained';
  return `crowi-admin access-repair preview --request-file <${action.kind}.json>`;
}

/** What a stored repair result says, in words: never a success unless it repaired, and a stop that may have changed something says so. */
function RepairResultText({ result }: { result: RecoveryRepairResult }) {
  if (result.outcome === 'repaired') {
    return (
      <span>
        {result.resolution === 'closed-unproven'
          ? m['admin.access.repair_result_closed_unproven']()
          : m['admin.access.repair_result_repaired']({ resolution: result.resolution })}
      </span>
    );
  }
  if (result.outcome === 'failed') {
    return <span>{result.partial ? m['admin.access.repair_result_failed_partial']() : m['admin.access.repair_result_failed_clean']()}</span>;
  }
  return (
    <span>
      {result.code === 'REPAIR_MAINTENANCE_REQUIRED'
        ? m['admin.access.repair_result_maintenance']()
        : m['admin.access.repair_result_pending']({ code: result.code })}
    </span>
  );
}

/**
 * The actions of one listed row. A maintenance action is shown as the CLI line to run (with the identifiers it needs);
 * the only button is the retry of a repair's own notifications. A creation is resumed or cancelled from its own
 * routes. Nothing here selects a manager, a pointer or a target.
 */
function RowActions({ actions, pageId }: { actions: RecoveryAction[]; pageId?: string }) {
  const resume = useResumeRecoveryRepair();
  const [checked, setChecked] = useState<string | null>(null);
  const stored = useRecoveryRepairResult(checked);
  const result = resume.data ?? stored.data;
  if (actions.length === 0) return <p className="text-muted-foreground">{m['admin.access.repair_restore_metadata']()}</p>;
  return (
    <ul className="space-y-1 pl-4" data-testid="repair-actions">
      {actions.map((action, index) => (
        <li key={`${action.kind}-${index}`}>
          {action.kind === 'retry-obligations' ? (
            <span className="space-x-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!action.available || !action.repairOperationId || resume.isPending}
                onClick={() => action.repairOperationId && resume.mutate(action.repairOperationId)}
              >
                {m['admin.access.repair_retry']()}
              </Button>
              {action.repairOperationId && (
                <Button type="button" size="sm" variant="ghost" onClick={() => setChecked(action.repairOperationId ?? null)}>
                  {m['admin.access.repair_check']()}
                </Button>
              )}
            </span>
          ) : action.kind === 'creation-resume' || action.kind === 'creation-cancel' ? (
            <span>{m['admin.access.repair_creation_hint']({ pageId: pageId ?? '-' })}</span>
          ) : (
            <span>
              {action.available
                ? m['admin.access.repair_action_maintenance']({ command: cliCommandOf(action) })
                : m['admin.access.repair_action_unavailable']({ action: action.kind, code: action.code ?? '-' })}
            </span>
          )}
        </li>
      ))}
      {result && (
        <li data-testid="repair-result">
          {result.operationId}: <RepairResultText result={result} />
        </li>
      )}
    </ul>
  );
}

type RecoveryGroup = { total: number; truncated: boolean; items: ({ repairOwner: string; repairActions?: RecoveryAction[] } & Record<string, unknown>)[] };

function RecoverySection() {
  const recovery = useAdminRecovery();
  const sweep = useAdminSweep();
  const [report, setReport] = useState<AuthorizationSweepReport | null>(null);

  const runSweep = async (cursor: AuthorizationSweepReport['nextCursor']) => setReport(await sweep.mutateAsync({ cursor }));

  const groups: { label: string; group: RecoveryGroup }[] = recovery.data
    ? [
        ...(Object.keys(CATEGORY_LABELS) as (keyof RecoveryReport['categories'])[]).map((key) => ({
          label: CATEGORY_LABELS[key](),
          group: recovery.data.categories[key] as RecoveryGroup,
        })),
        { label: m['admin.access.health_issues'](), group: recovery.data.healthIssues as RecoveryGroup },
      ]
    : [];
  // A truncated group may list fewer rows than it counts; the count decides whether it needs attention.
  const flagged = groups.filter(({ group }) => group.total > 0);
  const clear = groups.filter(({ group }) => group.total === 0);

  return (
    <Card>
      <CardHeader>
        <CardTitle>{m['admin.access.recovery_heading']()}</CardTitle>
        <CardDescription>{m['admin.access.recovery_lead']()}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {recovery.isLoading && <LoadingSpinner />}
        {recovery.error && <ErrorAlert message={recovery.error instanceof Error ? recovery.error.message : m['admin.access.failed_to_load']()} />}
        {recovery.data && flagged.length === 0 && (
          <p className="text-sm" data-testid="recovery-all-clear">
            {m['admin.access.recovery_none']({ count: groups.length })}
          </p>
        )}
        {flagged.length > 0 && (
          <>
            <p className="text-muted-foreground text-xs">{m['admin.access.recovery_note']()}</p>
            {flagged.map(({ label, group }) => (
              <section key={label} className="space-y-2 rounded-md border p-3" aria-label={label}>
                <h3 className="flex flex-wrap items-baseline gap-x-2 text-sm font-semibold">
                  {label}
                  <span className="text-muted-foreground text-xs font-normal">
                    {m['admin.access.recovery_total']({ total: group.total })}
                    {group.truncated ? ` · ${m['admin.access.recovery_truncated']()}` : ''}
                  </span>
                </h3>
                {group.items.length > 0 && (
                  <ul className="space-y-2 text-xs">
                    {group.items.map((row, index) => (
                      <li key={`${label}-${index}`} className="space-y-1">
                        <p className="font-mono break-all">
                          {describeRow(row)} — {m['admin.access.repair_owner']({ owner: row.repairOwner })}
                        </p>
                        <RowActions actions={row.repairActions ?? []} pageId={typeof row.pageId === 'string' ? row.pageId : undefined} />
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            ))}
            {clear.length > 0 && (
              <p className="text-muted-foreground text-xs" data-testid="recovery-clear">
                {m['admin.access.recovery_clean']({ labels: clear.map(({ label }) => label).join(' · ') })}
              </p>
            )}
          </>
        )}
        <div className="space-y-2">
          <Button type="button" variant="outline" onClick={() => void runSweep(null)} disabled={sweep.isPending}>
            {m['admin.access.run_sweep']()}
          </Button>
          {report && (
            <div className="text-sm" data-testid="sweep-report">
              <p>
                {m['admin.access.sweep_counts']({
                  resumed: report.counts.resumed,
                  completed: report.counts.completed,
                  pending: report.counts.pending,
                  issues: report.counts.issues,
                })}
              </p>
              <p className="text-muted-foreground text-xs">{m['admin.access.sweep_completed_note']()}</p>
              {report.issue === 'sweep-not-quiescent' && <p>{m['admin.access.sweep_not_quiescent']()}</p>}
              {report.issues.length > 0 && (
                <ul className="font-mono text-xs">
                  {report.issues.map((issue, index) => (
                    <li key={`${issue.code}-${index}`}>{describeRow(issue)}</li>
                  ))}
                </ul>
              )}
              {report.nextCursor && (
                <Button type="button" size="sm" variant="outline" onClick={() => void runSweep(report.nextCursor)} disabled={sweep.isPending}>
                  {m['admin.access.continue_sweep']()}
                </Button>
              )}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
