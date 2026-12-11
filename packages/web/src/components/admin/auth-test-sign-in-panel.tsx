'use client';

import type { AuthProvider, AuthTestSignInResult } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CircleCheck, CircleMinus, CircleX, Loader2 } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { type ReactNode, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ErrorAlert } from '@/components/ui/error-alert';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { apiClient } from '@/lib/api-client';
import { errorMessage } from '@/lib/error-message';
import { ADMIN_ROLE_LIST_LIMIT, useAdminRoles } from '@/lib/use-admin-access';
import { adminAuthProviderKeys, useExternalRoles } from '@/lib/use-admin-auth-providers';

async function responseError(response: { json: () => Promise<unknown> }): Promise<Error> {
  const body = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  return new Error(errorMessage(body?.error?.code, body?.error?.message));
}

function useStartAuthTestSignIn(name: string) {
  return useMutation<void, Error>({
    mutationFn: async () => {
      // `credentials: 'include'` so the state cookie is stored when the web app and the api are on different origins.
      const response = await apiClient.admin.auth.providers[':name']['test-sign-in'].$post({ param: { name } }, { init: { credentials: 'include' } });
      if (response.status !== 200) throw await responseError(response);
      const { authorizationUrl } = (await response.json()) as { authorizationUrl: string };
      window.location.assign(authorizationUrl);
    },
  });
}

function useAuthTestSignInResult(name: string, code: string | null) {
  return useQuery<AuthTestSignInResult, Error>({
    queryKey: [...adminAuthProviderKeys.all, 'test-sign-in', name, code ?? ''],
    enabled: code !== null,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const response = await apiClient.admin.auth.providers[':name']['test-sign-in'][':code'].$get({ param: { name, code: code as string } });
      if (response.status === 200) return (await response.json()) as AuthTestSignInResult;
      if (response.status === 404) throw new Error(m['admin.auth_test.result_gone']());
      throw await responseError(response);
    },
  });
}

/**
 * Try one sign-in provider with the administrator's own account. `code` and `error` are what the provider's
 * callback put in the URL for this provider.
 */
export function AuthTestSignInPanel({ provider, code, error }: { provider: AuthProvider; code: string | null; error: string | null }) {
  // What the callback brought back is kept here, because it is removed from the URL once it is shown.
  const [returned] = useState(() => ({ code, error }));
  const start = useStartAuthTestSignIn(provider.name);
  const result = useAuthTestSignInResult(provider.name, returned.code);
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const shown = returned.error !== null || result.data !== undefined || result.isError;
  const stillInUrl = code !== null || error !== null;
  useEffect(() => {
    if (!shown || !stillInUrl) return;
    const next = new URLSearchParams(searchParams.toString());
    next.delete('auth_test');
    next.delete('auth_test_error');
    router.replace(`${pathname}?${next}`, { scroll: false });
  }, [shown, stillInUrl, searchParams, pathname, router]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>{m['admin.auth_test.title']({ name: provider.name })}</CardTitle>
        <CardDescription>{m['admin.auth_test.lead']()}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <Button type="button" disabled={!provider.configured || start.isPending} onClick={() => start.mutate()}>
          {start.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
          {m['admin.auth_test.start']()}
        </Button>
        {!provider.configured && <p className="text-muted-foreground text-sm">{m['admin.auth_test.unconfigured']()}</p>}
        {start.error && <ErrorAlert message={start.error.message} />}
        {returned.error !== null && (
          <ErrorAlert message={returned.error === 'session_changed' ? m['admin.auth_test.session_changed']() : m['admin.auth_test.invalid_state']()} />
        )}
        {result.isLoading && <LoadingSpinner />}
        {result.error && (
          <div className="space-y-2">
            <ErrorAlert message={result.error.message} />
            <Button type="button" size="sm" variant="outline" onClick={() => void result.refetch()}>
              {m['admin.authorization.reload']()}
            </Button>
          </div>
        )}
        {/* Mounted before there is a result: a live region inserted together with its text may never be announced. */}
        <div role="status" className="sr-only">
          {result.data && m['admin.auth_test.result_ready']()}
        </div>
        {result.data && <AuthTestResultView result={result.data} />}
      </CardContent>
    </Card>
  );
}

type Tone = 'passed' | 'failed' | 'neutral';

const TONE_ICONS = {
  passed: { Icon: CircleCheck, className: 'text-green-700 dark:text-green-400', label: m['admin.auth_test.passed'] },
  failed: { Icon: CircleX, className: 'text-destructive', label: m['admin.auth_test.failed'] },
  neutral: { Icon: CircleMinus, className: 'text-muted-foreground', label: m['admin.auth_test.not_judged'] },
} as const;

/** One check of the result: its heading, whether it passed, and what was found. */
function Check({ title, tone, summary, children }: { title: string; tone: Tone; summary: string; children?: ReactNode }) {
  const { Icon, className, label } = TONE_ICONS[tone];
  return (
    <section aria-label={title} className="space-y-1.5 px-3 py-3" data-tone={tone}>
      <h3 className="flex items-center gap-1.5 font-medium">
        <Icon className={`h-4 w-4 shrink-0 ${className}`} role="img" aria-label={label()} />
        {title}
      </h3>
      <p>{summary}</p>
      {children}
    </section>
  );
}

const EXCHANGE_FAILURES = {
  idp_error: m['admin.auth_test.exchange_idp_error'],
  exchange_failed: m['admin.auth_test.exchange_exchange_failed'],
  oidc_verification_failed: m['admin.auth_test.exchange_oidc_verification_failed'],
  provider_unconfigured: m['admin.auth_test.exchange_provider_unconfigured'],
} as const;

type Group = NonNullable<AuthTestSignInResult['group']>;

const GROUP_FAILURES = {
  'not-configured': m['admin.auth_test.group_reason_not_configured'],
  unreachable: m['admin.auth_test.group_reason_unreachable'],
  'auth-failed': m['admin.auth_test.group_reason_auth_failed'],
  'resource-missing': m['admin.auth_test.group_reason_resource_missing'],
  'rate-limited': m['admin.auth_test.group_reason_rate_limited'],
  malformed: m['admin.auth_test.group_reason_malformed'],
  unknown: m['admin.auth_test.group_reason_unknown'],
} satisfies Record<Extract<Group, { status: 'failed' }>['reason'], () => string>;

const GATES = {
  admitted: m['admin.auth_test.group_admitted'],
  'required-role-missing': m['admin.auth_test.group_required_role_missing'],
  pending: m['admin.auth_test.group_pending'],
} as const;

type Preview = Extract<NonNullable<AuthTestSignInResult['roles']>, { status: 'preview' }>;

const ROLE_CHANGES = {
  join: m['admin.auth_test.change_join'],
  leave: m['admin.auth_test.change_leave'],
  keep: m['admin.auth_test.change_keep'],
  'stay-out': m['admin.auth_test.change_stay_out'],
  'refused-limit': m['admin.auth_test.change_refused_limit'],
  conflicted: m['admin.auth_test.change_conflicted'],
} satisfies Record<Preview['items'][number]['change'], () => string>;

const NOT_APPLIED = {
  'sign-in-refused': m['admin.auth_test.roles_sign_in_refused'],
  'no-report': m['admin.auth_test.roles_no_report'],
  'invalid-report': m['admin.auth_test.roles_invalid_report'],
  'plan-failed': m['admin.auth_test.roles_plan_failed'],
} as const;

function AuthTestResultView({ result }: { result: AuthTestSignInResult }) {
  const { exchange, profile, group, requiredRoles, mappings, roles } = result;
  const directory = useExternalRoles(result.provider, { enabled: requiredRoles !== null || mappings !== null });
  // The provider's own role names, when a bot can list them; without them an id is never called wrong.
  const externalNames = directory.data?.status === 'ok' ? new Map(directory.data.roles.map((role) => [role.id, role.name])) : null;
  const crowiRoles = useAdminRoles({ limit: ADMIN_ROLE_LIST_LIMIT }, { enabled: mappings !== null });
  const crowiName = (roleId: string) => crowiRoles.data?.items.find((role) => role.id === roleId)?.displayName ?? roleId;

  return (
    <div className="divide-y rounded-md border text-sm" data-testid="auth-test-result">
      <Check
        title={m['admin.auth_test.exchange_heading']()}
        tone={exchange.status === 'passed' ? 'passed' : 'failed'}
        summary={exchange.status === 'passed' ? m['admin.auth_test.exchange_passed']() : EXCHANGE_FAILURES[exchange.reason]()}
      />
      <Check
        title={m['admin.auth_test.profile_heading']()}
        tone={profile.status === 'accepted' ? 'passed' : profile.status === 'rejected' ? 'failed' : 'neutral'}
        summary={
          profile.status === 'accepted'
            ? m['admin.auth_test.profile_accepted']()
            : profile.status === 'rejected'
              ? m['admin.auth_test.profile_rejected']()
              : m['admin.auth_test.profile_not_run']()
        }
      >
        {profile.status === 'accepted' && (
          <ul className="text-muted-foreground list-disc pl-5">
            <li className="break-all">
              {profile.providerUserId === null
                ? m['admin.auth_test.profile_user_id_unshown']()
                : m['admin.auth_test.profile_user_id']({ id: profile.providerUserId })}
            </li>
            <li>{profile.email === 'verified' ? m['admin.auth_test.profile_email_verified']() : m['admin.auth_test.profile_email_absent']()}</li>
          </ul>
        )}
      </Check>
      {group && (
        <Check
          title={m['admin.auth_test.group_heading']({ provider: result.provider })}
          tone={group.status === 'member' && group.gate === 'admitted' ? 'passed' : 'failed'}
          summary={
            group.status === 'member'
              ? GATES[group.gate]()
              : group.status === 'not-a-member'
                ? m['admin.auth_test.group_not_a_member']()
                : GROUP_FAILURES[group.reason]()
          }
        />
      )}
      {requiredRoles && (
        <Check
          title={m['admin.auth_test.required_heading']()}
          tone={requiredRoles.allowed === null ? 'neutral' : requiredRoles.allowed ? 'passed' : 'failed'}
          summary={
            requiredRoles.allowed === null
              ? m['admin.auth_test.required_unknown']()
              : requiredRoles.allowed
                ? m['admin.auth_test.required_allowed']()
                : m['admin.auth_test.required_refused']()
          }
        >
          <ul className="space-y-1">
            {requiredRoles.items.map((item) => (
              <ExternalRoleLine key={item.externalId} externalId={item.externalId} held={item.held} names={externalNames} />
            ))}
          </ul>
        </Check>
      )}
      {mappings && (
        <Check
          title={m['admin.auth_test.mappings_heading']()}
          tone={externalNames && mappings.items.some((item) => !externalNames.has(item.externalId)) ? 'failed' : 'neutral'}
          summary={mappings.items.length === 0 ? m['admin.auth_test.mappings_none']() : m['admin.auth_test.mappings_lead']()}
        >
          <ul className="space-y-1">
            {mappings.items.map((item) => (
              <ExternalRoleLine key={`${item.roleId}:${item.externalId}`} externalId={item.externalId} held={item.held} names={externalNames}>
                {item.label !== null && <span className="text-muted-foreground break-all">({item.label})</span>}
                <span className="break-all">{m['admin.auth_test.mapping_role']({ name: crowiName(item.roleId) })}</span>
              </ExternalRoleLine>
            ))}
          </ul>
          {mappings.truncated && <p className="text-muted-foreground text-xs">{m['admin.auth_test.mappings_truncated']()}</p>}
        </Check>
      )}
      {roles && (
        <Check
          title={m['admin.auth_test.roles_heading']()}
          tone="neutral"
          summary={
            roles.status === 'not-applied'
              ? NOT_APPLIED[roles.reason]()
              : roles.items.length === 0
                ? m['admin.auth_test.roles_none']()
                : m['admin.auth_test.roles_lead']()
          }
        >
          {roles.status === 'preview' && (
            <ul className="space-y-1">
              {roles.items.map((item) => (
                <li key={item.roleId} className="flex flex-wrap gap-x-2">
                  <span className="font-medium break-all">{item.roleName}</span>
                  <span>{ROLE_CHANGES[item.change]()}</span>
                </li>
              ))}
            </ul>
          )}
        </Check>
      )}
    </div>
  );
}

/** One external role id: its name, and whether the account holds it. An id the provider's group does not have is an error. */
function ExternalRoleLine({
  externalId,
  held,
  names,
  children,
}: {
  externalId: string;
  held: boolean | null;
  names: ReadonlyMap<string, string> | null;
  children?: ReactNode;
}) {
  const name = names?.get(externalId);
  const missing = names !== null && name === undefined;
  return (
    <li className="flex flex-wrap items-baseline gap-x-2">
      {name !== undefined && <span className="font-medium break-all">{name}</span>}
      <span className="text-muted-foreground font-mono text-xs break-all">{externalId}</span>
      {children}
      {missing ? (
        <span className="text-destructive font-medium">{m['admin.auth_test.missing']()}</span>
      ) : (
        <span>{held === null ? m['admin.auth_test.held_unknown']() : held ? m['admin.auth_test.held']() : m['admin.auth_test.not_held']()}</span>
      )}
    </li>
  );
}
