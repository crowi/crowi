'use client';

import type { Role } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Search, Users, X } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { AdminOperationPanel } from '@/components/admin/admin-operation-status';
import { type MappingFlow, RoleExternalKeysSection, useMappingFlow } from '@/components/admin/role-external-keys-section';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ErrorAlert } from '@/components/ui/error-alert';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { UserAvatar } from '@/components/user-avatar';
import { UserLine, userText } from '@/components/user-picker';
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
import { useDebouncedValue } from '@/lib/use-debounced-value';
import { activeAdminUserSource, type PickerUser } from '@/lib/user-picker-sources';
import { cn } from '@/lib/utils';

type Runner = ReturnType<typeof useAdminOperationRunner>;

/**
 * /admin/roles
 *
 * Roles, their members, and where each Role is used. Every change goes through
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
  const mappingFlow = useMappingFlow(runner, setOpened);
  const [newName, setNewName] = useState('');
  const selected = (opened && data?.items.find((role) => role.id === opened.id)) ?? opened;

  // A kept Role is not dropped by a list reload, so a deletion closes it here and makes sure nothing reopens it.
  const closeDeleted = (roleId: string) => {
    setOpened((current) => (current?.id === roleId ? null : current));
    memberFlow.forget(roleId);
    mappingFlow.forget(roleId);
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
          if (request.kind === 'external-key.set') await mappingFlow.followUp(request, outcome);
          if (request.kind === 'member.add' || request.kind === 'member.remove') await memberFlow.followUp(request, outcome);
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
          <div className="flex flex-wrap gap-2">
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

      {selected && <RoleDetail key={selected.id} role={selected} runner={runner} memberFlow={memberFlow} mappingFlow={mappingFlow} onDeleted={closeDeleted} />}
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
  mappingFlow,
  onDeleted,
}: {
  role: Role;
  runner: Runner;
  memberFlow: MemberChangeFlow;
  mappingFlow: MappingFlow;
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
      <CardHeader className="flex flex-row flex-wrap items-center gap-2">
        <CardTitle>{role.displayName}</CardTitle>
        <OwnershipBadge ownership={role.ownership} />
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
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button type="button" variant="destructive" disabled={runner.isPending}>
                    {m['admin.roles.delete']()}
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{m['admin.roles.delete_dialog_title']({ name: role.displayName })}</AlertDialogTitle>
                    <AlertDialogDescription>{m['admin.roles.delete_dialog_body']()}</AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{m['common.cancel']()}</AlertDialogCancel>
                    <AlertDialogAction className={buttonVariants({ variant: 'destructive' })} onClick={() => void remove()}>
                      {m['admin.roles.delete_dialog_confirm']()}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          </form>
        )}
        <MembersSection role={role} runner={runner} flow={memberFlow} />
        <RoleExternalKeysSection role={role} runner={runner} flow={mappingFlow} />
        <UsageSection role={role} />
      </CardContent>
    </Card>
  );
}

function OwnershipBadge({ ownership }: { ownership: Role['ownership'] }) {
  if (ownership.kind === 'unowned') return null;
  return (
    <span
      className={cn(
        'rounded-full border px-2 py-0.5 text-xs',
        ownership.kind === 'conflicted' ? 'border-destructive text-destructive' : 'text-muted-foreground',
      )}
      data-testid="role-ownership"
    >
      {ownership.kind === 'owned'
        ? m['admin.roles.ownership_owned']({ provider: ownership.provider })
        : m['admin.roles.ownership_conflicted']({ providers: ownership.providers.join(', ') })}
    </span>
  );
}

/** Why this Role's members cannot be changed by hand, or `null` when they can. The server enforces it. */
const managedMembersText = (ownership: Role['ownership']): string | null => {
  switch (ownership.kind) {
    case 'owned':
      return m['admin.roles.ownership_owned_members']({ provider: ownership.provider });
    case 'conflicted':
      return m['admin.roles.ownership_conflicted_members']();
    default:
      return null;
  }
};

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

  /** Add one member without re-reading the Role's caches; the caller re-reads once after its batch with `invalidate`. */
  const add = async (role: Role, userId: string) => {
    roles.current.set(role.id, role);
    const request: MemberRequest = { kind: 'member.add', roleId: role.id, userId };
    const outcome = await runner.run(request, { silent: true });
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
    invalidate: runner.invalidate,
    remove,
    confirmRemoval,
    cancelConfirmation: () => setConfirmation(null),
  };
}

/** Why an add was refused, in the add dialog. Codes not specific to adding a member read as everywhere else. */
const memberAddErrorText = (code: string): string => {
  switch (code) {
    case 'VALIDATION_ERROR':
      return m['admin.roles.add_error_invalid_user']();
    case 'NOT_FOUND':
      return m['admin.roles.add_error_not_found']();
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

type RoleMemberRow = NonNullable<ReturnType<typeof useAdminRoleMembers>['data']>['items'][number];

const matchesText = (query: string, ...fields: (string | null | undefined)[]): boolean => {
  const needle = query.trim().toLowerCase();
  return needle.length === 0 || fields.some((field) => field?.toLowerCase().includes(needle));
};

function MembersSection({ role, runner, flow }: { role: Role; runner: Runner; flow: MemberChangeFlow }) {
  const [after, setAfter] = useState<string | undefined>(undefined);
  const members = useAdminRoleMembers(role.membership === 'implicit-all' ? null : role.id, { after, limit: 100 });
  const [filter, setFilter] = useState('');
  const [adding, setAdding] = useState(false);
  const managedNoteId = useId();
  const managedText = managedMembersText(role.ownership);
  const managed = managedText !== null;
  const describedBy = managed ? managedNoteId : undefined;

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
  const items = members.data?.items ?? [];
  const shown = items.filter((member) => (member.user ? matchesText(filter, member.user.name, member.user.username) : matchesText(filter, member.userId)));
  const memberIds = new Set(items.map((member) => member.userId));
  // The members route takes no search, so the filter and the add dialog see only the page loaded here.
  const paged = Boolean(members.data?.next) || after !== undefined;

  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">{m['admin.roles.members_heading']()}</h2>
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2" aria-hidden="true" />
          <Input
            type="text"
            className="pr-8 pl-8"
            aria-label={m['admin.roles.member_filter_label']()}
            placeholder={m['admin.roles.member_filter_placeholder']()}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          {filter.length > 0 && (
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2 rounded-full p-0.5"
              aria-label={m['admin.roles.member_filter_clear']()}
              onClick={() => setFilter('')}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
        <Button type="button" disabled={managed} aria-describedby={describedBy} onClick={() => setAdding(true)}>
          {m['admin.roles.add_member']()}
        </Button>
      </div>
      {managed && (
        <p id={managedNoteId} className="text-muted-foreground text-sm">
          {managedText}
        </p>
      )}
      {paged && <p className="text-muted-foreground text-xs">{m['admin.roles.member_filter_page_only']()}</p>}

      {members.isLoading && <LoadingSpinner />}
      {members.error && <ErrorAlert message={members.error instanceof Error ? members.error.message : m['admin.roles.failed_to_load']()} />}
      {members.data && items.length === 0 && filter.trim().length === 0 && (
        <p className="text-muted-foreground rounded-md border px-3 py-6 text-center text-sm">{m['admin.roles.members_empty']()}</p>
      )}
      {members.data && shown.length === 0 && filter.trim().length > 0 && (
        <div className="flex flex-col items-center gap-2 rounded-md border px-3 py-8 text-center text-sm" data-testid="members-no-match">
          <Users className="text-muted-foreground h-8 w-8" aria-hidden="true" />
          <p>{m['admin.roles.members_no_match']()}</p>
          <Button type="button" variant="link" className="h-auto p-0" disabled={managed} aria-describedby={describedBy} onClick={() => setAdding(true)}>
            {m['admin.roles.members_no_match_add']()}
          </Button>
        </div>
      )}
      {shown.length > 0 && (
        <ul className="divide-y rounded-md border" aria-label={m['admin.roles.members_heading']()}>
          {shown.map((member) => (
            <MemberRow
              key={member.userId}
              member={member}
              disabled={runner.isPending || managed}
              describedBy={describedBy}
              onRemove={() => void flow.remove(role, member.userId)}
            />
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
          {userCheckText(userCheck.userId, userCheck.result)}
        </p>
      )}

      <AddMembersDialog open={adding && !managed} onOpenChange={setAdding} role={role} memberIds={memberIds} flow={flow} />
    </section>
  );
}

const userCheckText = (userId: string, result: UserCheckResult): string =>
  result.kind === 'found'
    ? m['admin.roles.user_recheck_found']({ userId, status: String(result.status ?? '') })
    : result.kind === 'missing'
      ? m['admin.roles.user_recheck_missing']({ userId })
      : m['admin.roles.user_recheck_failed']({ userId });

function MemberRow({
  member,
  disabled,
  describedBy,
  onRemove,
}: {
  member: RoleMemberRow;
  disabled: boolean;
  describedBy: string | undefined;
  onRemove: () => void;
}) {
  const label = member.user ? userText({ state: 'found', user: member.user }, member.userId) : member.userId;
  return (
    <li className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
      {member.user ? (
        <UserLine user={member.user} />
      ) : (
        <span className="min-w-0">
          {m['admin.roles.member_user_deleted']()} <span className="text-muted-foreground font-mono text-xs">{member.userId}</span>
        </span>
      )}
      <Button
        type="button"
        size="icon"
        variant="outline"
        className="h-8 w-8 shrink-0 rounded-full"
        aria-label={m['admin.roles.remove_member_named']({ name: label })}
        aria-describedby={describedBy}
        disabled={disabled}
        onClick={onRemove}
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </Button>
    </li>
  );
}

/** At most this many users are added in one go. */
const MAX_SELECTION = 30;
const CANDIDATE_PAGE_SIZE = 100;
const SEARCH_DEBOUNCE_MS = 300;
const candidateSource = activeAdminUserSource;

function AddMembersDialog({
  open,
  onOpenChange,
  role,
  memberIds,
  flow,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  role: Role;
  memberIds: ReadonlySet<string>;
  flow: MemberChangeFlow;
}) {
  const [submitting, setSubmitting] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{m['admin.roles.add_member']()}</DialogTitle>
          <DialogDescription>{m['admin.roles.add_dialog_lead']({ max: MAX_SELECTION, name: role.displayName })}</DialogDescription>
        </DialogHeader>
        {open && (
          <AddMembersForm
            role={role}
            memberIds={memberIds}
            flow={flow}
            submitting={submitting}
            setSubmitting={setSubmitting}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function AddMembersForm({
  role,
  memberIds,
  flow,
  submitting,
  setSubmitting,
  onClose,
}: {
  role: Role;
  memberIds: ReadonlySet<string>;
  flow: MemberChangeFlow;
  submitting: boolean;
  setSubmitting: (value: boolean) => void;
  onClose: () => void;
}) {
  const listHeadingId = useId();
  const [text, setText] = useState('');
  const query = useDebouncedValue(text.trim(), SEARCH_DEBOUNCE_MS);
  const [selected, setSelected] = useState<ReadonlyMap<string, PickerUser>>(() => new Map());
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [alreadyMembers, setAlreadyMembers] = useState<readonly PickerUser[]>([]);

  // Every active user when there are few enough of them (`null` otherwise: the wiki is searched instead).
  const all = useQuery({
    queryKey: [...candidateSource.queryKey, 'all'],
    queryFn: async () => (await candidateSource.listAll?.()) ?? null,
    staleTime: 30 * 1000,
    refetchOnWindowFocus: false,
  });
  const searchMode = all.data === null;
  const awaitingQuery = searchMode && query.length === 0;
  const searched = useQuery({
    queryKey: [...candidateSource.queryKey, 'search', query],
    queryFn: () => candidateSource.search(query, CANDIDATE_PAGE_SIZE),
    enabled: searchMode && query.length > 0,
    staleTime: 30 * 1000,
    refetchOnWindowFocus: false,
  });

  const source: PickerUser[] | undefined = all.data ? all.data.filter((user) => matchesText(text, user.name, user.username, user.email)) : searched.data;
  const candidates = (awaitingQuery ? [] : (source ?? [])).filter((user) => !memberIds.has(user._id));
  const full = selected.size >= MAX_SELECTION;
  const userCheck = flow.userCheck?.roleId === role.id ? flow.userCheck : null;

  const toggle = (user: PickerUser) => {
    setSelected((current) => {
      const next = new Map(current);
      if (next.has(user._id)) next.delete(user._id);
      else if (next.size < MAX_SELECTION) next.set(user._id, user);
      return next;
    });
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (selected.size === 0 || submitting) return;
    setSubmitting(true);
    const failed = new Map<string, string>();
    const already: PickerUser[] = [];
    let answered: string | null = null;
    try {
      // One add per user, in order: there is no bulk add, and each add carries its own idempotency key and follow-up.
      for (const user of selected.values()) {
        const outcome = await flow.add(role, user._id);
        if (outcome.kind === 'succeeded' || outcome.kind === 'failed') answered = user._id;
        // A user who already is a member ends where the add would have left them, so it is not a failure.
        if (outcome.kind === 'failed' && outcome.code === 'ALREADY_A_MEMBER') already.push(user);
        else if (outcome.kind === 'failed') failed.set(user._id, memberAddErrorText(outcome.code));
      }
    } finally {
      setSubmitting(false);
      // The Role's members and usage are re-read once for the whole batch, as one add would re-read them.
      if (answered) flow.invalidate({ kind: 'member.add', roleId: role.id, userId: answered });
    }
    // A 202 or a lost answer is not a refusal: the status panel holds it for a status check, so it leaves the selection.
    setSelected((current) => new Map([...current].filter(([id]) => failed.has(id))));
    setFailures(failed);
    setAlreadyMembers(already);
    if (failed.size === 0) onClose();
  };

  const chips = [...selected.values()];

  return (
    <form onSubmit={submit} className="min-w-0 space-y-3">
      <div className="border-input focus-within:border-ring focus-within:ring-ring/50 flex min-h-9 flex-wrap items-center gap-1.5 rounded-md border px-2 py-1.5 focus-within:ring-[3px]">
        <Search className="text-muted-foreground h-4 w-4 shrink-0" aria-hidden="true" />
        {chips.map((user) => (
          <span key={user._id} className="bg-secondary flex items-center gap-1 rounded-full py-0.5 pr-1 pl-0.5 text-xs" data-testid="selected-chip">
            <UserAvatar user={{ name: user.name, username: user.username, image: user.image ?? null }} size="xs" />
            <span className="max-w-32 truncate font-medium">{userText({ state: 'found', user }, user._id)}</span>
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground rounded-full p-0.5"
              aria-label={m['admin.roles.add_dialog_unselect']({ name: userText({ state: 'found', user }, user._id) })}
              disabled={submitting}
              onClick={() => toggle(user)}
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </span>
        ))}
        <input
          type="text"
          autoComplete="off"
          className="placeholder:text-muted-foreground min-w-32 flex-1 bg-transparent py-0.5 text-sm outline-none"
          aria-label={m['admin.roles.add_dialog_search_label']()}
          placeholder={m['admin.roles.add_dialog_search_placeholder']()}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // Enter in the search field never sends the add.
            if (e.key === 'Enter') e.preventDefault();
          }}
        />
      </div>

      {failures.size > 0 && (
        <div className="text-destructive space-y-1 text-sm" role="alert" data-testid="member-add-error">
          <p>{m['admin.roles.add_dialog_failed_lead']({ count: failures.size })}</p>
          <ul className="list-disc pl-5">
            {[...failures].map(([id, reason]) => (
              <li key={id}>
                <span className="font-medium">{nameOf(selected.get(id), id)}</span>: {reason}
                {userCheck?.userId === id && <span className="text-muted-foreground block">{userCheckText(id, userCheck.result)}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {failures.size > 0 && alreadyMembers.length > 0 && (
        <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-sm" data-testid="member-add-already">
          {alreadyMembers.map((user) => (
            <li key={user._id}>
              <span className="font-medium">{nameOf(user, user._id)}</span>: {m['admin.roles.add_dialog_already_member']()}
            </li>
          ))}
        </ul>
      )}

      <div className="space-y-1">
        <h3 id={listHeadingId} className="text-muted-foreground text-xs font-semibold">
          {m['admin.roles.add_dialog_candidates']()}
        </h3>
        <div className="max-h-72 overflow-y-auto rounded-md border">
          {(all.isPending || (searchMode && !awaitingQuery && searched.isPending)) && <LoadingSpinner size="sm" />}
          {(all.isError || searched.isError) && <ErrorAlert message={m['admin.roles.add_dialog_load_failed']()} />}
          {awaitingQuery && <p className="text-muted-foreground px-3 py-6 text-center text-sm">{m['admin.roles.add_dialog_search_prompt']()}</p>}
          {source !== undefined && !awaitingQuery && candidates.length === 0 && (
            <p className="text-muted-foreground px-3 py-6 text-center text-sm">{m['admin.roles.add_dialog_no_users']()}</p>
          )}
          {candidates.length > 0 && (
            <ul aria-labelledby={listHeadingId} className="divide-y">
              {candidates.map((user) => {
                const checked = selected.has(user._id);
                const disabled = submitting || (full && !checked);
                return (
                  <li key={user._id}>
                    <label
                      className={cn(
                        'flex cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-accent',
                        disabled && 'cursor-not-allowed opacity-60 hover:bg-transparent',
                      )}
                    >
                      <input type="checkbox" className="accent-primary h-4 w-4 shrink-0" checked={checked} disabled={disabled} onChange={() => toggle(user)} />
                      <UserLine user={user} />
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {full && (
          <p className="text-muted-foreground text-xs" data-testid="selection-limit">
            {m['admin.roles.add_dialog_limit_reached']({ max: MAX_SELECTION })}
          </p>
        )}
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>
          {m['common.cancel']()}
        </Button>
        <Button type="submit" disabled={submitting || selected.size === 0}>
          {m['admin.roles.add_dialog_submit']()}
        </Button>
      </DialogFooter>
    </form>
  );
}

const nameOf = (user: PickerUser | undefined, id: string): string => (user ? userText({ state: 'found', user }, id) : id);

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
