'use client';

import type { Role } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { AdminOperationPanel } from '@/components/admin/admin-operation-status';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ErrorAlert } from '@/components/ui/error-alert';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { UserPicker, useKnownUsers } from '@/components/user-picker';
import { errorMessage } from '@/lib/error-message';
import { levelLabel } from '@/lib/page-access-labels';
import {
  type AdminAuthorizationRequest,
  type AdminFailureDetails,
  type AdminMutationOutcome,
  adminRoleKeys,
  recheckUserInAdminList,
  useAdminOperationRunner,
  useAdminRoleMembers,
  useAdminRoles,
  useAdminRoleUsage,
} from '@/lib/use-admin-access';
import { adminUserSource, type PickerUser } from '@/lib/user-picker-sources';
import { cn } from '@/lib/utils';

type Runner = ReturnType<typeof useAdminOperationRunner>;

/**
 * /admin/roles
 *
 * Roles, their members, where each Role is used, and its external identity keys. Every change goes through
 * the idempotent admin operations; the status panel says whether a change finished, is waiting for its
 * invalidation, is still running, or was refused. Authorization (admin only) is enforced by the surrounding
 * (admin) layout.
 */
export default function AdminRolesPage() {
  const newRoleNameId = useId();
  const [after, setAfter] = useState<string | undefined>(undefined);
  const { data, isLoading, error, refetch } = useAdminRoles({ after, limit: 100 });
  const runner = useAdminOperationRunner();
  // The open Role is kept as read, not looked up in the list page shown now: walking the list must not close it,
  // and the answer to a membership change reopens the Role it was sent for, wherever the administrator has gone since.
  const [opened, setOpened] = useState<Role | null>(null);
  const memberFlow = useMemberChangeFlow(runner, setOpened);
  const [newName, setNewName] = useState('');
  const selected = (opened && data?.items.find((role) => role.id === opened.id)) ?? opened;

  // A kept Role is not dropped by a list reload, so a deletion closes it here and makes sure nothing reopens it.
  const closeDeleted = (roleId: string) => {
    setOpened((current) => (current?.id === roleId ? null : current));
    memberFlow.forget(roleId);
  };

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (newName.trim().length === 0) return;
    const outcome = await runner.run({ kind: 'role.create', body: { displayName: newName } });
    if (outcome.kind === 'succeeded') setNewName('');
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{m['admin.nav_roles']()}</h1>
        <p className="text-muted-foreground mt-1 text-sm">{m['admin.roles.lead']()}</p>
      </div>

      <AdminOperationPanel
        runner={runner}
        onRecheckOutcome={async (request, outcome) => {
          if (request.kind === 'role.delete' && outcome.kind === 'succeeded') closeDeleted(request.roleId);
          if (request.kind !== 'member.add' && request.kind !== 'member.remove') return;
          await memberFlow.followUp(request, outcome);
        }}
      />

      <Card>
        <CardHeader>
          <CardTitle>{m['admin.roles.list_heading']()}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={create} className="flex items-end gap-2">
            <div className="flex-1 space-y-1">
              <Label htmlFor={newRoleNameId}>{m['admin.roles.field_display_name']()}</Label>
              <Input id={newRoleNameId} value={newName} onChange={(e) => setNewName(e.target.value)} />
            </div>
            <Button type="submit" disabled={runner.isPending || newName.trim().length === 0}>
              {m['admin.roles.create']()}
            </Button>
          </form>

          {isLoading && <LoadingSpinner />}
          {error && <ErrorAlert message={error instanceof Error ? error.message : m['admin.roles.failed_to_load']()} />}
          {data && (
            <ul className="divide-y rounded-md border" aria-label={m['admin.roles.list_heading']()}>
              {data.items.map((role) => {
                const isOpen = selected?.id === role.id;
                return (
                  <li key={role.id}>
                    <button
                      type="button"
                      aria-current={isOpen ? 'true' : undefined}
                      className={cn(
                        'flex w-full items-center gap-3 px-3 py-2 text-left text-sm transition-colors',
                        'hover:bg-accent focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset',
                        isOpen && 'bg-accent',
                      )}
                      onClick={() => setOpened(role)}
                    >
                      <span className="min-w-0 flex-1 truncate font-medium">{role.displayName}</span>
                      <span className="text-muted-foreground shrink-0">
                        {role.membership === 'implicit-all' ? m['admin.roles.everyone_members']() : m['admin.roles.member_count']({ count: role.memberCount })}
                      </span>
                      <ChevronRight className="text-muted-foreground h-4 w-4 shrink-0" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="flex gap-2">
            {after && (
              <Button type="button" variant="outline" size="sm" onClick={() => setAfter(undefined)}>
                {m['admin.roles.first_page']()}
              </Button>
            )}
            {data?.next && (
              <Button type="button" variant="outline" size="sm" onClick={() => setAfter(data.next ?? undefined)}>
                {m['admin.roles.next_page']()}
              </Button>
            )}
            <Button type="button" variant="ghost" size="sm" onClick={() => void refetch()}>
              {m['admin.authorization.reload']()}
            </Button>
          </div>
        </CardContent>
      </Card>

      {selected && <RoleDetail key={selected.id} role={selected} runner={runner} memberFlow={memberFlow} onDeleted={closeDeleted} />}
    </div>
  );
}

type RoleEditBase = Pick<Role, 'displayName' | 'normalizedName' | 'description'>;

const editBaseOf = (role: RoleEditBase): RoleEditBase => ({
  displayName: role.displayName,
  normalizedName: role.normalizedName,
  description: role.description,
});

function RoleDetail({
  role,
  runner,
  memberFlow,
  onDeleted,
}: {
  role: Role;
  runner: Runner;
  memberFlow: MemberChangeFlow;
  onDeleted: (roleId: string) => void;
}) {
  const displayNameId = useId();
  const descriptionId = useId();
  // The edit compares against, and renames from, the Role as it was when the edit started. A reload that brings
  // in another administrator's rename must not turn an untouched name field into a rename back to the old name.
  const [base, setBase] = useState<RoleEditBase>(() => editBaseOf(role));
  const [displayName, setDisplayName] = useState(role.displayName);
  const [description, setDescription] = useState(role.description);

  const remove = async () => {
    if ((await runner.run({ kind: 'role.delete', roleId: role.id })).kind === 'succeeded') onDeleted(role.id);
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    const renaming = displayName !== base.displayName;
    const outcome = await runner.run({
      kind: 'role.update',
      roleId: role.id,
      body: {
        ...(renaming ? { displayName, expectedNormalizedName: base.normalizedName } : {}),
        ...(description !== base.description ? { description } : {}),
      },
    });
    const saved = outcome.kind === 'succeeded' ? (outcome.body.role as RoleEditBase | undefined) : undefined;
    if (saved) {
      setBase(editBaseOf(saved));
      setDisplayName(saved.displayName);
      setDescription(saved.description);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>{role.displayName}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-6">
        {!role.protected && (
          <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={displayNameId}>{m['admin.roles.field_display_name']()}</Label>
              <Input id={displayNameId} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={descriptionId}>{m['admin.roles.field_description']()}</Label>
              <Input id={descriptionId} value={description} onChange={(e) => setDescription(e.target.value)} />
            </div>
            <div className="flex gap-2 sm:col-span-2">
              <Button type="submit" disabled={runner.isPending}>
                {m['admin.common.submit']()}
              </Button>
              <Button type="button" variant="destructive" disabled={runner.isPending} onClick={() => void remove()}>
                {m['admin.roles.delete']()}
              </Button>
            </div>
          </form>
        )}
        <MembersSection role={role} runner={runner} flow={memberFlow} />
        <UsageSection role={role} />
      </CardContent>
    </Card>
  );
}

type UserCheckResult = { kind: 'found'; status: number | undefined } | { kind: 'missing' } | { kind: 'failed' };
type UserCheck = { roleId: string; userId: string; result: UserCheckResult } | null;
type RemovalConfirmation = { roleId: string; userId: string; digest: string; policies: NonNullable<AdminFailureDetails['policies']> } | null;
type MemberRequest = Extract<AdminAuthorizationRequest, { kind: 'member.add' | 'member.remove' }>;
type MemberChangeFlow = ReturnType<typeof useMemberChangeFlow>;

/**
 * Membership changes and what their answers lead to. It lives with the status panel rather than with one Role's
 * members, because a status check can resend a change of a Role that is not the one open now; the confirmation
 * and the user check name the Role they belong to.
 */
function useMemberChangeFlow(runner: Runner, open: (role: Role) => void) {
  const client = useQueryClient();
  const [userCheck, setUserCheck] = useState<UserCheck>(null);
  const [confirmation, setConfirmation] = useState<RemovalConfirmation>(null);
  // Every membership change is sent from an open Role; its answer, first or from a status check, reopens that Role from here.
  const roles = useRef(new Map<string, Role>());
  const deleted = useRef(new Set<string>());

  /** Open the request's Role so what its answer leads to is visible. A deleted Role is never shown again. */
  const show = (roleId: string): boolean => {
    const role = roles.current.get(roleId);
    if (!role || deleted.current.has(roleId)) return false;
    open(role);
    return true;
  };

  const forget = (roleId: string) => {
    deleted.current.add(roleId);
    roles.current.delete(roleId);
    runner.drop((request) => (request.kind === 'member.add' || request.kind === 'member.remove') && request.roleId === roleId);
    setConfirmation((current) => (current?.roleId === roleId ? null : current));
    setUserCheck((current) => (current?.roleId === roleId ? null : current));
  };

  /** After a replayed refusal, look the user up in the admin user list by id. It never blocks a removal, and a failed lookup is shown, not thrown. */
  const recheckUser = async (roleId: string, userId: string, outcome: AdminMutationOutcome) => {
    // Only a stored refusal replays as its code alone; a 5xx says nothing about the user and its key stays held for a status check.
    if (outcome.kind !== 'failed' || !outcome.codeOnly || outcome.status >= 500) return;
    let result: UserCheckResult;
    try {
      const found = await recheckUserInAdminList(userId);
      result = found.found ? { kind: 'found', status: found.status } : { kind: 'missing' };
    } catch {
      result = { kind: 'failed' };
    }
    if (show(roleId)) setUserCheck({ roleId, userId, result });
  };

  const askForConfirmation = (roleId: string, userId: string, outcome: AdminMutationOutcome): boolean => {
    if (outcome.kind !== 'failed' || outcome.code !== 'DESTRUCTIVE_CONFIRMATION_REQUIRED' || !outcome.details?.digest) return false;
    if (show(roleId)) setConfirmation({ roleId, userId, digest: outcome.details.digest, policies: outcome.details.policies ?? [] });
    return true;
  };

  /** What an answer to a membership change leads to, whether it came from a first send or from a status check that resent it. */
  const followUp = async (request: MemberRequest, outcome: AdminMutationOutcome) => {
    const { roleId, userId } = request;
    if (deleted.current.has(roleId)) return;
    if (request.kind === 'member.remove') {
      if (askForConfirmation(roleId, userId, outcome)) return;
      if (outcome.kind === 'failed' && outcome.code === 'DESTRUCTIVE_CONFIRMATION_REQUIRED') {
        // A replayed refusal names no digest: re-read the Role's members and usage, then ask again, unconfirmed and
        // under a new key, to learn what the removal would lose now.
        await Promise.all([
          client.invalidateQueries({ queryKey: [...adminRoleKeys.all, 'members', roleId], refetchType: 'all' }),
          client.invalidateQueries({ queryKey: [...adminRoleKeys.all, 'usage', roleId], refetchType: 'all' }),
        ]);
        askForConfirmation(roleId, userId, await runner.run({ kind: 'member.remove', roleId, userId }));
        return;
      }
    }
    await recheckUser(roleId, userId, outcome);
  };

  const add = async (role: Role, userId: string) => {
    roles.current.set(role.id, role);
    const request: MemberRequest = { kind: 'member.add', roleId: role.id, userId };
    const outcome = await runner.run(request);
    await followUp(request, outcome);
    return outcome;
  };

  const remove = async (role: Role, userId: string) => {
    roles.current.set(role.id, role);
    setConfirmation(null);
    const request: MemberRequest = { kind: 'member.remove', roleId: role.id, userId };
    await followUp(request, await runner.run(request));
  };

  const confirmRemoval = async () => {
    if (!confirmation) return;
    const { roleId, userId, digest } = confirmation;
    setConfirmation(null);
    const outcome = await runner.run({ kind: 'member.remove', roleId, userId, confirmDestructive: true, confirmationDigest: digest });
    askForConfirmation(roleId, userId, outcome);
  };

  return {
    userCheck,
    confirmation,
    forget,
    followUp,
    add,
    remove,
    confirmRemoval,
    cancelConfirmation: () => setConfirmation(null),
  };
}

/** Why an add was refused, at the add form. Codes not specific to adding a member read as everywhere else. */
const memberAddErrorText = (code: string): string => {
  switch (code) {
    case 'VALIDATION_ERROR':
      return m['admin.roles.add_error_invalid_user']();
    case 'NOT_FOUND':
      return m['admin.roles.add_error_not_found']();
    case 'ALREADY_A_MEMBER':
      return m['admin.roles.add_error_already_member']();
    case 'ROLE_INACTIVE':
      return m['admin.roles.add_error_role_inactive']();
    case 'ROLE_IMPLICIT':
      return m['admin.roles.add_error_role_implicit']();
    // For a member add this is the per-user cap on Roles, not the cap on how many Roles the wiki has.
    case 'ROLE_LIMIT_EXCEEDED':
      return m['admin.roles.add_error_user_role_limit']();
    case 'ACTOR_GENERATION_STALE':
      return m['admin.roles.add_error_user_changed']();
    case 'AUTHORIZATION_OPERATION_IN_PROGRESS':
      return m['admin.roles.add_error_in_progress']();
    default:
      return errorMessage(code, m['admin.roles.add_error_generic']());
  }
};

function MembersSection({ role, runner, flow }: { role: Role; runner: Runner; flow: MemberChangeFlow }) {
  const [after, setAfter] = useState<string | undefined>(undefined);
  const members = useAdminRoleMembers(role.membership === 'implicit-all' ? null : role.id, { after, limit: 100 });
  const [picked, setPicked] = useState<PickerUser | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const known = useKnownUsers(adminUserSource, []);

  if (role.membership === 'implicit-all') {
    return (
      <section className="space-y-2">
        <h2 className="text-lg font-semibold">{m['admin.roles.members_heading']()}</h2>
        <p className="text-sm">{m['admin.roles.everyone_members']()}</p>
      </section>
    );
  }

  const confirmation = flow.confirmation?.roleId === role.id ? flow.confirmation : null;
  const userCheck = flow.userCheck?.roleId === role.id ? flow.userCheck : null;

  const memberIds = new Set(members.data?.items.map((member) => member.userId));

  const pick = (user: PickerUser | null) => {
    if (user) known.remember(user);
    setPicked(user);
    setAddError(null);
  };

  const add = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!picked) return;
    setAddError(null);
    const outcome = await flow.add(role, picked._id);
    if (outcome.kind === 'succeeded') setPicked(null);
    if (outcome.kind === 'failed') setAddError(memberAddErrorText(outcome.code));
  };

  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">{m['admin.roles.members_heading']()}</h2>
      {members.isLoading && <LoadingSpinner />}
      {members.data && (
        <ul className="divide-y rounded-md border" aria-label={m['admin.roles.members_heading']()}>
          {members.data.items.map((member) => (
            <li key={member.userId} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
              {member.user ? (
                <span className="min-w-0">
                  <span className="font-medium">{member.user.name || member.user.username}</span>{' '}
                  <span className="text-muted-foreground">@{member.user.username}</span>
                </span>
              ) : (
                <span className="min-w-0">
                  {m['admin.roles.member_user_deleted']()} <span className="text-muted-foreground font-mono text-xs">{member.userId}</span>
                </span>
              )}
              <Button type="button" size="sm" variant="outline" disabled={runner.isPending} onClick={() => void flow.remove(role, member.userId)}>
                {m['admin.roles.remove_member']()}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {members.data?.next && (
        <Button type="button" size="sm" variant="outline" onClick={() => setAfter(members.data?.next ?? undefined)}>
          {m['admin.roles.next_page']()}
        </Button>
      )}

      {confirmation && (
        <div className="space-y-2 rounded-md border border-destructive p-3 text-sm" role="alertdialog" aria-label={m['admin.roles.confirm_remove_heading']()}>
          <p className="font-medium">{m['admin.roles.confirm_remove_heading']()}</p>
          <p>{m['admin.roles.confirm_remove_body']()}</p>
          <ul className="list-disc pl-5">
            {confirmation.policies.map((policy) => (
              <li key={policy.policyId} className="font-mono text-xs">
                {policy.policyId}
                {policy.anchorPageId ? ` / ${policy.anchorPageId}` : ` / ${m['admin.roles.scope_root']()}`}
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button type="button" size="sm" variant="destructive" onClick={() => void flow.confirmRemoval()}>
              {m['admin.roles.confirm_remove']()}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={flow.cancelConfirmation}>
              {m['common.cancel']()}
            </Button>
          </div>
        </div>
      )}

      {userCheck && (
        <p className="text-sm" data-testid="user-recheck">
          {userCheck.result.kind === 'found'
            ? m['admin.roles.user_recheck_found']({ userId: userCheck.userId, status: String(userCheck.result.status ?? '') })
            : userCheck.result.kind === 'missing'
              ? m['admin.roles.user_recheck_missing']({ userId: userCheck.userId })
              : m['admin.roles.user_recheck_failed']({ userId: userCheck.userId })}
        </p>
      )}

      <form onSubmit={add} className="space-y-2">
        <UserPicker
          source={adminUserSource}
          value={picked?._id ?? ''}
          onChange={pick}
          resolve={known.resolve}
          takenIds={memberIds}
          label={m['user_picker.search_label']()}
        />
        {addError && (
          <p className="text-destructive text-sm" role="alert" data-testid="member-add-error">
            {addError}
          </p>
        )}
        <Button type="submit" disabled={runner.isPending || picked === null}>
          {m['admin.roles.add_member']()}
        </Button>
      </form>
    </section>
  );
}

function UsageSection({ role }: { role: Role }) {
  const [after, setAfter] = useState<string | undefined>(undefined);
  const usage = useAdminRoleUsage(role.id, { after, limit: 100 });
  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-lg font-semibold">{m['admin.roles.usage_heading']()}</h2>
        <p className="text-muted-foreground text-sm">{m['admin.roles.usage_lead']()}</p>
      </div>
      {usage.isLoading && <LoadingSpinner />}
      {usage.error && <ErrorAlert message={usage.error instanceof Error ? usage.error.message : m['admin.roles.failed_to_load']()} />}
      {usage.data && (
        <>
          <ul className="divide-y rounded-md border" aria-label={m['admin.roles.usage_heading']()}>
            {usage.data.items.length === 0 && <li className="px-3 py-2 text-sm">{m['admin.roles.usage_none']()}</li>}
            {usage.data.items.map((item) => (
              <li key={item.policyId} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <span className="min-w-0 break-all">
                  {item.scope === 'root' ? m['admin.roles.scope_root']() : (item.scope.path ?? m['admin.roles.path_hidden']())}
                </span>
                {item.health === 'healthy' ? (
                  <span className="shrink-0">{levelLabel(item.level)}</span>
                ) : (
                  <span className="text-destructive shrink-0">{m['admin.roles.usage_unreadable']()}</span>
                )}
              </li>
            ))}
          </ul>
          {usage.data.items.some((item) => item.health === 'unhealthy') && (
            <Alert variant="destructive" data-testid="usage-unreadable">
              <AlertDescription>{m['admin.roles.usage_unreadable_note']()}</AlertDescription>
            </Alert>
          )}
          {usage.data.next && (
            <Button type="button" size="sm" variant="outline" onClick={() => setAfter(usage.data?.next ?? undefined)}>
              {m['admin.roles.next_page']()}
            </Button>
          )}
        </>
      )}
    </section>
  );
}
