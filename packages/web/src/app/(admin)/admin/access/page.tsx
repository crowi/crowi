'use client';

import { useState } from 'react';
import type { AuthorizationSweepReport, DestructiveReason, RecoveryAction, RecoveryRepairResult, RecoveryReport, RootPolicy } from '@crowi/api-contract';
import { AdminOperationPanel } from '@/components/admin/admin-operation-status';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ErrorAlert } from '@/components/ui/error-alert';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import {
  type AdminAuthorizationRequest,
  type AdminMutationOutcome,
  useAdminAuditEvents,
  useAdminOperationRunner,
  useAdminRecovery,
  useAdminRootPolicy,
  useAdminSweep,
  useRecoveryRepairResult,
  useResumeRecoveryRepair,
} from '@/lib/use-admin-access';
import { m } from '@paraglide/messages.js';

type BindingRow = { principalType: string; principalId: string; level: string };
/** An edit of the root: the rows being edited and the head revision they were read from, kept together until published or discarded. */
type Draft = { rows: BindingRow[]; baseRevision: string | null };
type Confirmation = { digest: string; reason: DestructiveReason; bindings: BindingRow[]; baseRevision: string | null } | null;

const LEVELS = ['none', 'read', 'comment', 'edit', 'manage'] as const;
const PRINCIPAL_TYPES = ['role', 'user', 'linkClaimant'] as const;

/**
 * /admin/access
 *
 * The root policy, the administrators' audit trail, and the recovery listing with the explicit sweep. The
 * listing names what is broken by identifier and what can be done about it; repairs run only from the
 * maintenance CLI, so this page shows the command to run and retries only the notifications a repair still owes.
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
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation>(null);

  const current: RootPolicy | undefined = root.data;
  // An unedited form shows the current root and publishes over its revision; an edit keeps the revision it started
  // from, so a change another administrator published meanwhile is refused as stale instead of being overwritten.
  const rows: BindingRow[] = draft?.rows ?? (current?.health === 'healthy' ? current.bindings.map((b) => ({ ...b })) : []);
  const baseRevision: string | null = draft ? draft.baseRevision : (current?.headRevision ?? null);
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

  return (
    <Card>
      <CardHeader>
        <CardTitle>{m['admin.access.root_heading']()}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <AdminOperationPanel runner={runner} onRecheckOutcome={followUpRecheck} />
        {root.isLoading && <LoadingSpinner />}
        {root.error && <ErrorAlert message={root.error instanceof Error ? root.error.message : m['admin.access.failed_to_load']()} />}
        {current && (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid="root-policy-health">
            <dt>{m['admin.access.health']()}</dt>
            <dd>{current.health === 'healthy' ? m['admin.access.health_healthy']() : m['admin.access.health_unhealthy']({ code: current.code })}</dd>
            <dt>{m['admin.access.head_revision']()}</dt>
            <dd className="font-mono text-xs">{current.headRevision ?? m['admin.access.head_revision_none']()}</dd>
          </dl>
        )}
        {current?.health === 'healthy' && <p className="text-muted-foreground text-xs">{m['admin.access.health_note']()}</p>}
        {current?.health === 'unhealthy' && <p className="text-sm">{m['admin.access.unhealthy_replace']()}</p>}

        {current && (
          <form onSubmit={save} className="space-y-3">
            {rows.map((row, index) => (
              <div key={`${index}-${row.principalType}`} className="grid gap-2 sm:grid-cols-[10rem_1fr_8rem_auto]">
                <select
                  aria-label={m['admin.access.principal_type']()}
                  className="rounded-md border px-2 py-1 text-sm"
                  value={row.principalType}
                  onChange={(e) => update(index, { principalType: e.target.value })}
                >
                  {PRINCIPAL_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {type}
                    </option>
                  ))}
                </select>
                <Input aria-label={m['admin.access.principal_id']()} value={row.principalId} onChange={(e) => update(index, { principalId: e.target.value })} />
                <select
                  aria-label={m['admin.access.level']()}
                  className="rounded-md border px-2 py-1 text-sm"
                  value={row.level}
                  onChange={(e) => update(index, { level: e.target.value })}
                >
                  {LEVELS.map((level) => (
                    <option key={level} value={level}>
                      {level}
                    </option>
                  ))}
                </select>
                <Button type="button" variant="outline" size="sm" onClick={() => edit(rows.filter((_, i) => i !== index))}>
                  {m['common.delete']()}
                </Button>
              </div>
            ))}
            <div className="flex gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => edit([...rows, { principalType: 'user', principalId: '', level: 'read' }])}>
                {m['admin.access.add_binding']()}
              </Button>
              {draft && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setDraft(null);
                    setConfirmation(null);
                  }}
                >
                  {m['admin.access.discard_draft']()}
                </Button>
              )}
              <Button type="submit" disabled={runner.isPending || rows.length === 0}>
                {m['admin.access.save_root']()}
              </Button>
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

function AuditSection() {
  const [cursors, setCursors] = useState<string[]>([]);
  const [roleFilter, setRoleFilter] = useState('');
  const [appliedFilter, setAppliedFilter] = useState<string | undefined>(undefined);
  const after = cursors[cursors.length - 1];
  const audit = useAdminAuditEvents({ after, roleId: appliedFilter });

  return (
    <Card>
      <CardHeader>
        <CardTitle>{m['admin.access.audit_heading']()}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <form
          className="flex items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            setCursors([]);
            setAppliedFilter(roleFilter.trim() || undefined);
          }}
        >
          <div className="flex-1 space-y-1">
            <Label htmlFor="audit-role-filter">{m['admin.access.audit_role_filter']()}</Label>
            <Input id="audit-role-filter" value={roleFilter} onChange={(e) => setRoleFilter(e.target.value)} />
          </div>
          <Button type="submit" variant="outline">
            {m['admin.access.audit_apply_filter']()}
          </Button>
        </form>
        {audit.isLoading && <LoadingSpinner />}
        {audit.error && <ErrorAlert message={audit.error instanceof Error ? audit.error.message : m['admin.access.failed_to_load']()} />}
        {audit.data && (
          <ul className="divide-y rounded-md border text-sm" aria-label={m['admin.access.audit_heading']()}>
            {audit.data.items.map((event) => (
              <li key={event.id} className="grid gap-1 px-3 py-2">
                <span>
                  {new Date(event.at).toLocaleString()} — {event.kind} — {event.outcome}
                </span>
                <span className="text-muted-foreground font-mono text-xs">
                  {[event.target.roleId, event.target.userId, event.target.policyId, event.target.provider].filter(Boolean).join(' / ')} · {event.operationId}
                </span>
              </li>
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

function RecoverySection() {
  const recovery = useAdminRecovery();
  const sweep = useAdminSweep();
  const [report, setReport] = useState<AuthorizationSweepReport | null>(null);

  const runSweep = async (cursor: AuthorizationSweepReport['nextCursor']) => setReport(await sweep.mutateAsync({ cursor }));

  type Group = { total: number; truncated: boolean; items: ({ repairOwner: string; repairActions?: RecoveryAction[] } & Record<string, unknown>)[] };
  const groups: [string, Group][] = recovery.data
    ? [
        ...(Object.keys(CATEGORY_LABELS) as (keyof RecoveryReport['categories'])[]).map(
          (key) => [CATEGORY_LABELS[key](), recovery.data.categories[key] as Group] as [string, Group],
        ),
        [m['admin.access.health_issues'](), recovery.data.healthIssues as Group],
      ]
    : [];

  return (
    <Card>
      <CardHeader>
        <CardTitle>{m['admin.access.recovery_heading']()}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-muted-foreground text-xs">{m['admin.access.recovery_note']()}</p>
        <p className="text-muted-foreground text-xs">{m['admin.access.repair_cli_hint']()}</p>
        {recovery.isLoading && <LoadingSpinner />}
        {recovery.error && <ErrorAlert message={recovery.error instanceof Error ? recovery.error.message : m['admin.access.failed_to_load']()} />}
        {groups.map(([label, group]) => (
          <section key={label} className="space-y-1" aria-label={label}>
            <h3 className="text-sm font-semibold">
              {label} ({m['admin.access.recovery_total']({ total: group.total })}
              {group.truncated ? `, ${m['admin.access.recovery_truncated']()}` : ''})
            </h3>
            {group.items.length > 0 && (
              <ul className="space-y-1 text-xs">
                {group.items.map((row, index) => (
                  <li key={`${label}-${index}`} className="font-mono">
                    {describeRow(row)} — {m['admin.access.repair_owner']({ owner: row.repairOwner })}
                    <RowActions actions={row.repairActions ?? []} pageId={typeof row.pageId === 'string' ? row.pageId : undefined} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}
        <div className="space-y-2">
          <Button type="button" onClick={() => void runSweep(null)} disabled={sweep.isPending}>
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
