'use client';

import type { AuthProvider, Role, RoleExternalKey } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useId, useRef, useState } from 'react';
import { OptionSelect } from '@/components/page-access/binding-row-parts';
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
import { ErrorAlert } from '@/components/ui/error-alert';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { errorMessage } from '@/lib/error-message';
import { type AdminAuthorizationRequest, type AdminMutationOutcome, type useAdminOperationRunner, useAdminRoleExternalKeys } from '@/lib/use-admin-access';
import { directoryReasonText, useAdminAuthProviders, useExternalRoles } from '@/lib/use-admin-auth-providers';

type Runner = ReturnType<typeof useAdminOperationRunner>;
type SetRequest = Extract<AdminAuthorizationRequest, { kind: 'external-key.set' }>;
type PendingConfirmation = { request: SetRequest; memberCount: number; managesPolicy: boolean; stale: boolean };
export type MappingFlow = ReturnType<typeof useMappingFlow>;

/** 1..256 printable ASCII characters without spaces: what the server accepts as an external id. */
const EXTERNAL_ID_INPUT = /^[\x21-\x7e]{1,256}$/;
const LABEL_MAX_LENGTH = 64;

const isConfirmationRefusal = (outcome: AdminMutationOutcome): outcome is Extract<AdminMutationOutcome, { kind: 'failed' }> =>
  outcome.kind === 'failed' && (outcome.code === 'MAPPING_CONFIRMATION_REQUIRED' || outcome.code === 'MAPPING_CONFIRMATION_STALE');

const refusalText = (outcome: Extract<AdminMutationOutcome, { kind: 'failed' }>): string =>
  outcome.code === 'EXTERNAL_KEY_OWNER_CONFLICT' && outcome.details?.provider
    ? m['admin.roles.external_keys.owner_conflict']({ provider: outcome.details.provider })
    : errorMessage(outcome.code, m['errors.unknown']());

const withoutConfirmation = (request: SetRequest): SetRequest => ({ ...request, confirmation: undefined });

/**
 * Adding a mapping and what the answers lead to. It lives with the status panel rather than with one Role's section,
 * because a status check can resend an add of a Role that is not the one open now; `show` reopens that Role.
 */
export function useMappingFlow(runner: Runner, show: (role: Role) => void) {
  const [confirmation, setConfirmation] = useState<PendingConfirmation | null>(null);
  const [refusal, setRefusal] = useState<{ roleId: string; text: string } | null>(null);
  /** Bumped on every successful add, so the add form starts empty again. */
  const [added, setAdded] = useState(0);
  const roles = useRef(new Map<string, Role>());

  /** A Role that was deleted since is no longer in the map, so it is never shown again. */
  const reveal = (roleId: string): boolean => {
    const role = roles.current.get(roleId);
    if (role) show(role);
    return role !== undefined;
  };

  const askForConfirmation = (request: SetRequest, outcome: AdminMutationOutcome): boolean => {
    if (!isConfirmationRefusal(outcome)) return false;
    const { memberCount, managesPolicy } = outcome.details ?? {};
    if (memberCount === undefined || managesPolicy === undefined) return false;
    if (reveal(request.roleId)) {
      setConfirmation({ request: withoutConfirmation(request), memberCount, managesPolicy, stale: outcome.code === 'MAPPING_CONFIRMATION_STALE' });
    }
    return true;
  };

  /** What an answer to an add leads to, whether it came from a first send or from a status check that resent it. */
  const followUp = async (request: SetRequest, outcome: AdminMutationOutcome) => {
    if (!roles.current.has(request.roleId)) return;
    if (askForConfirmation(request, outcome)) return;
    let answer = outcome;
    if (isConfirmationRefusal(outcome)) {
      // A replayed refusal is its code alone: ask once more, unconfirmed and under a new key, to learn the values.
      answer = await runner.run(withoutConfirmation(request));
      if (askForConfirmation(request, answer)) return;
    }
    if (answer.kind === 'succeeded') setAdded((count) => count + 1);
    else if (answer.kind === 'failed' && reveal(request.roleId)) setRefusal({ roleId: request.roleId, text: refusalText(answer) });
  };

  const send = async (request: SetRequest) => {
    setConfirmation(null);
    setRefusal(null);
    await followUp(request, await runner.run(request));
  };

  return {
    confirmation,
    refusal,
    added,
    followUp,
    add: (role: Role, request: SetRequest) => {
      roles.current.set(role.id, role);
      return send(request);
    },
    confirm: async () => {
      if (!confirmation) return;
      const { request, memberCount, managesPolicy } = confirmation;
      await send({ ...request, confirmation: { memberCount, managesPolicy } });
    },
    cancel: () => setConfirmation(null),
    forget: (roleId: string) => {
      roles.current.delete(roleId);
      runner.drop((request) => request.kind.startsWith('external-key.') && 'roleId' in request && request.roleId === roleId);
      setConfirmation((current) => (current?.request.roleId === roleId ? null : current));
    },
  };
}

/** The external group roles mapped to an explicit Role: the list, adding one, relabelling and removing. */
export function RoleExternalKeysSection({ role, runner, flow }: { role: Role; runner: Runner; flow: MappingFlow }) {
  if (role.membership === 'implicit-all') return null;
  return <ExternalKeys role={role} runner={runner} flow={flow} />;
}

function ExternalKeys({ role, runner, flow }: { role: Role; runner: Runner; flow: MappingFlow }) {
  const [after, setAfter] = useState<string | undefined>(undefined);
  const keys = useAdminRoleExternalKeys(role.id, { after });
  const providers = useAdminAuthProviders();
  const syncing = providers.data?.items.filter((provider) => provider.syncsExternalRoles);
  const items = keys.data?.items ?? [];
  const confirmation = flow.confirmation?.request.roleId === role.id ? flow.confirmation : null;

  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-lg font-semibold">{m['admin.roles.external_keys.heading']()}</h2>
        <p className="text-muted-foreground text-sm">{m['admin.roles.external_keys.lead']()}</p>
      </div>
      {keys.isLoading && <LoadingSpinner />}
      {keys.error && <ErrorAlert message={keys.error.message} />}
      {keys.data && items.length === 0 && <p className="text-muted-foreground text-sm">{m['admin.roles.external_keys.empty']()}</p>}
      {items.length > 0 && (
        <ul className="divide-y rounded-md border" aria-label={m['admin.roles.external_keys.heading']()}>
          {items.map((item) => (
            <ExternalKeyRow key={item.id} item={item} active={syncing?.some((provider) => provider.name === item.provider)} runner={runner} roleId={role.id} />
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        {after && (
          <Button type="button" size="sm" variant="outline" onClick={() => setAfter(undefined)}>
            {m['admin.roles.first_page']()}
          </Button>
        )}
        {keys.data?.next && (
          <Button type="button" size="sm" variant="outline" onClick={() => setAfter(keys.data?.next ?? undefined)}>
            {m['admin.roles.next_page']()}
          </Button>
        )}
      </div>

      {providers.error && <ErrorAlert message={providers.error.message} />}
      {syncing && syncing.length === 0 && <p className="text-muted-foreground text-sm">{m['admin.roles.external_keys.no_provider']()}</p>}
      {syncing && syncing.length > 0 && (
        <AddExternalKeyForm
          key={flow.added}
          role={role}
          providers={syncing}
          mapped={items}
          busy={runner.isPending}
          onAdd={(request) => void flow.add(role, request)}
        />
      )}
      {flow.refusal?.roleId === role.id && (
        <p className="text-destructive text-sm" role="alert" data-testid="external-key-refusal">
          {flow.refusal.text}
        </p>
      )}

      <MappingConfirmationDialog confirmation={confirmation} onConfirm={() => void flow.confirm()} onCancel={flow.cancel} />
    </section>
  );
}

const tagClass = 'rounded-full border px-2 py-0.5 text-xs';
const warningTagClass = `${tagClass} border-amber-500 text-amber-700 dark:text-amber-300`;

/** `active` is whether the mapping's provider syncs roles; `undefined` while that is not known yet. */
function ExternalKeyRow({ item, active, runner, roleId }: { item: RoleExternalKey; active: boolean | undefined; runner: Runner; roleId: string }) {
  const labelInputId = useId();
  const directory = useExternalRoles(item.provider, { enabled: active === true });
  const roles = active && directory.data?.status === 'ok' ? directory.data.roles : null;
  const externalName = roles?.find((role) => role.id === item.externalId)?.name;
  const [draft, setDraft] = useState<string | null>(null);
  const pair = { provider: item.provider, externalId: item.externalId };
  const target = `${item.provider} ${externalName ?? item.externalId}`;

  const saveLabel = async (event: React.FormEvent) => {
    event.preventDefault();
    const label = draft?.trim() || null;
    // The server refuses an unchanged label as a stale write.
    if (label === item.label) {
      setDraft(null);
      return;
    }
    const outcome = await runner.run({ kind: 'external-key.label', roleId, pair, label });
    if (outcome.kind === 'succeeded') setDraft(null);
  };

  return (
    <li className="space-y-2 px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{item.provider}</span>
        <span className="text-muted-foreground font-mono text-xs break-all">{item.externalId}</span>
        {externalName !== undefined && <span className="break-all">{externalName}</span>}
        {roles && externalName === undefined && <span className={warningTagClass}>{m['admin.roles.external_keys.missing']()}</span>}
        {active === false && <span className={warningTagClass}>{m['admin.roles.external_keys.inactive']()}</span>}
      </div>
      {active === false && <p className="text-muted-foreground text-xs">{m['admin.roles.external_keys.inactive_help']()}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {draft === null ? (
          <span className="text-muted-foreground min-w-0 break-all">{m['admin.roles.external_keys.label_value']({ label: item.label ?? '—' })}</span>
        ) : (
          <form onSubmit={saveLabel} className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <Label htmlFor={labelInputId} className="sr-only">
              {m['admin.roles.external_keys.label_field']()}
            </Label>
            <Input id={labelInputId} className="max-w-64" maxLength={LABEL_MAX_LENGTH} value={draft} onChange={(e) => setDraft(e.target.value)} />
            <Button type="submit" size="sm" disabled={runner.isPending}>
              {m['admin.roles.external_keys.label_save']()}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setDraft(null)}>
              {m['common.cancel']()}
            </Button>
          </form>
        )}
        <div className="flex gap-2">
          {draft === null && active !== false && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={m['admin.roles.external_keys.label_edit_named']({ target })}
              onClick={() => setDraft(item.label ?? '')}
            >
              {m['admin.roles.external_keys.label_edit']()}
            </Button>
          )}
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label={m['admin.roles.external_keys.remove_named']({ target })}
                disabled={runner.isPending}
              >
                {m['admin.roles.external_keys.remove']()}
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{m['admin.roles.external_keys.remove_title']({ target })}</AlertDialogTitle>
                <AlertDialogDescription>{m['admin.roles.external_keys.remove_body']({ provider: item.provider })}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{m['common.cancel']()}</AlertDialogCancel>
                <AlertDialogAction
                  className={buttonVariants({ variant: 'destructive' })}
                  onClick={() => void runner.run({ kind: 'external-key.unset', roleId, pair })}
                >
                  {m['admin.roles.external_keys.remove_confirm']()}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>
    </li>
  );
}

/** The group role is picked by name when the provider can list its roles, and typed as an id otherwise. */
function AddExternalKeyForm({
  role,
  providers,
  mapped,
  busy,
  onAdd,
}: {
  role: Role;
  providers: AuthProvider[];
  mapped: RoleExternalKey[];
  busy: boolean;
  onAdd: (request: SetRequest) => void;
}) {
  const externalIdId = useId();
  const labelId = useId();
  const helpId = useId();
  const errorId = useId();
  const [chosen, setChosen] = useState('');
  const provider = providers.some((candidate) => candidate.name === chosen) ? chosen : providers[0].name;
  const directory = useExternalRoles(provider);
  const [externalId, setExternalId] = useState('');
  const [label, setLabel] = useState('');
  const [problem, setProblem] = useState<'invalid' | 'already-mapped' | null>(null);

  const listed = directory.data?.status === 'ok' ? directory.data.roles : null;
  const taken = new Set(mapped.filter((item) => item.provider === provider).map((item) => item.externalId));

  const changeExternalId = (value: string) => {
    setExternalId(value);
    setProblem(null);
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const id = externalId.trim();
    if (!EXTERNAL_ID_INPUT.test(id)) {
      setProblem('invalid');
      return;
    }
    if (taken.has(id)) {
      setProblem('already-mapped');
      return;
    }
    const trimmedLabel = label.trim();
    onAdd({ kind: 'external-key.set', roleId: role.id, pair: { provider, externalId: id }, ...(trimmedLabel ? { label: trimmedLabel } : {}) });
  };

  return (
    <form onSubmit={submit} noValidate className="space-y-3 rounded-md border p-3" aria-label={m['admin.roles.external_keys.add_heading']()}>
      <h3 className="text-sm font-medium">{m['admin.roles.external_keys.add_heading']()}</h3>
      <div className="space-y-1">
        <span className="text-sm font-medium" aria-hidden="true">
          {m['admin.roles.external_keys.provider_field']()}
        </span>
        <OptionSelect
          label={m['admin.roles.external_keys.provider_field']()}
          className="sm:w-72"
          value={provider}
          options={providers.map((candidate) => ({ value: candidate.name, label: candidate.name }))}
          onChange={(value) => {
            setChosen(value);
            changeExternalId('');
          }}
        />
      </div>

      {directory.isLoading ? (
        <LoadingSpinner size="sm" />
      ) : listed ? (
        <div className="space-y-1">
          <span className="text-sm font-medium" aria-hidden="true">
            {m['admin.roles.external_keys.role_field']()}
          </span>
          <OptionSelect
            label={m['admin.roles.external_keys.role_field']()}
            className="sm:w-72"
            value={externalId}
            placeholder={m['admin.roles.external_keys.role_placeholder']()}
            options={listed.filter((candidate) => !taken.has(candidate.id)).map((candidate) => ({ value: candidate.id, label: candidate.name }))}
            onChange={changeExternalId}
          />
        </div>
      ) : (
        <div className="space-y-1">
          <Label htmlFor={externalIdId}>{m['admin.roles.external_keys.id_field']()}</Label>
          <Input
            id={externalIdId}
            className="font-mono sm:w-72"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            required
            aria-invalid={problem !== null}
            aria-describedby={problem ? `${errorId} ${helpId}` : helpId}
            value={externalId}
            onChange={(e) => changeExternalId(e.target.value)}
          />
          <p id={helpId} className="text-muted-foreground text-xs">
            {m['admin.roles.external_keys.id_help']()}
            {directory.data?.status === 'failed' && ` ${m['admin.plugins.external_roles.read_failed']({ reason: directoryReasonText(directory.data.reason) })}`}
          </p>
        </div>
      )}
      {problem && (
        <p id={errorId} className="text-destructive text-sm" role="alert">
          {problem === 'already-mapped'
            ? m['admin.roles.external_keys.already_mapped']()
            : listed
              ? m['admin.roles.external_keys.role_required']()
              : m['admin.roles.external_keys.id_invalid']()}
        </p>
      )}

      <div className="space-y-1">
        <Label htmlFor={labelId}>{m['admin.roles.external_keys.label_optional_field']()}</Label>
        <Input id={labelId} className="sm:w-72" maxLength={LABEL_MAX_LENGTH} value={label} onChange={(e) => setLabel(e.target.value)} />
      </div>

      <Button type="submit" disabled={busy}>
        {m['admin.roles.external_keys.add']()}
      </Button>
    </form>
  );
}

/** What the first mapping of a Role to a provider does to its members, confirmed against the values the server read. */
function MappingConfirmationDialog({
  confirmation,
  onConfirm,
  onCancel,
}: {
  confirmation: PendingConfirmation | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  if (!confirmation) return null;
  const provider = confirmation.request.pair.provider;
  return (
    <AlertDialog open onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{m['admin.roles.external_keys.confirm_title']({ provider })}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              {confirmation.stale && <p className="text-destructive">{m['errors.mapping_confirmation_stale']()}</p>}
              <ul className="list-disc space-y-1 pl-5">
                <li>{m['admin.roles.external_keys.confirm_member_count']({ count: confirmation.memberCount })}</li>
                <li>{confirmation.managesPolicy ? m['admin.roles.external_keys.confirm_manages']() : m['admin.roles.external_keys.confirm_not_manages']()}</li>
                <li>{m['admin.roles.external_keys.confirm_aligned']({ provider })}</li>
                <li>{m['admin.roles.external_keys.confirm_unlinked_stay']({ provider })}</li>
                {confirmation.managesPolicy && <li>{m['admin.roles.external_keys.confirm_manage_delegated']({ provider })}</li>}
              </ul>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{m['common.cancel']()}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{m['admin.roles.external_keys.confirm_action']()}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
