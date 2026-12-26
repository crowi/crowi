'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Loader2, RefreshCw } from 'lucide-react';
import { type AuthProvider, type SyncRunResult, UserStatusEnum } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ErrorAlert } from '@/components/ui/error-alert';
import { AuthProviderRequestError, directoryReasonText, useAdminAuthProviders, useSyncRun } from '@/lib/use-admin-auth-providers';

/** One card per sign-in provider the plugin registers; nothing for a plugin that registers none. */
export function AuthProviderToolsSection({ pluginName }: { pluginName: string }) {
  const { data, error } = useAdminAuthProviders();
  if (!data) return error ? <ErrorAlert message={error.message} /> : null;
  return (
    <>
      {data.items
        .filter((provider) => provider.plugin === pluginName)
        .map((provider) => (
          <AuthProviderCard key={provider.name} provider={provider} />
        ))}
    </>
  );
}

function AuthProviderCard({ provider }: { provider: AuthProvider }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{m['admin.auth_providers.title']({ name: provider.name })}</CardTitle>
        <CardDescription>{provider.buttonLabel}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">{m['admin.auth_providers.sign_in_label']()}</dt>
          <dd>{provider.configured ? m['admin.auth_providers.sign_in_configured']() : m['admin.auth_providers.sign_in_unconfigured']()}</dd>
          <dt className="text-muted-foreground">{m['admin.auth_providers.directory_label']()}</dt>
          <dd>{directoryStateText(provider.directory)}</dd>
        </dl>
        {provider.directory === 'unconfigured' && <p className="text-muted-foreground text-sm">{m['admin.auth_providers.bot_token_hint']()}</p>}
        {provider.syncsExternalRoles && provider.directory === 'configured' && <SyncNow providerName={provider.name} />}
      </CardContent>
    </Card>
  );
}

function directoryStateText(directory: AuthProvider['directory']): string {
  switch (directory) {
    case 'configured':
      return m['admin.auth_providers.directory_configured']();
    case 'unconfigured':
      return m['admin.auth_providers.directory_unconfigured']();
    case 'absent':
      return m['admin.auth_providers.directory_absent']();
  }
}

function SyncNow({ providerName }: { providerName: string }) {
  const sync = useSyncRun(providerName);
  // Held here rather than read from the mutation: a continuation that fails must keep the result it was continuing,
  // since that result carries the only way to resume.
  const [result, setResult] = useState<SyncRunResult | null>(null);
  const run = (after?: string) =>
    sync.mutate({ after }, { onSuccess: (latest) => setResult((earlier) => (earlier ? continuedResult(earlier, latest) : latest)) });

  return (
    <div>
      <SyncNowButton
        pending={sync.isPending}
        onConfirm={() => {
          setResult(null);
          run();
        }}
      />
      {sync.error && (
        <div className="mt-4">
          <ErrorAlert message={syncErrorText(sync.error)} />
        </div>
      )}
      <SyncRunResultPanel result={result} pending={sync.isPending} onContinue={run} />
    </div>
  );
}

const addCounts = <T extends Record<string, number>>(a: T, b: T): T => Object.fromEntries(Object.entries(a).map(([key, value]) => [key, value + b[key]])) as T;

/** The server reports each run on its own, so what the runs before a continuation found is kept here. */
function continuedResult(earlier: SyncRunResult, latest: SyncRunResult): SyncRunResult {
  return {
    ...latest,
    counts: { ...addCounts(earlier.counts, latest.counts), notReached: latest.counts.notReached },
    deltas: addCounts(earlier.deltas, latest.deltas),
    departed: [...new Map([...earlier.departed, ...latest.departed].map((user) => [user.userId, user])).values()],
    departedTruncated: earlier.departedTruncated || latest.departedTruncated,
  };
}

function syncErrorText(error: Error): string {
  if (!(error instanceof AuthProviderRequestError)) return m['admin.auth_providers.sync_failed']();
  return error.reason ? `${error.message} (${directoryReasonText(error.reason)})` : error.message;
}

function SyncNowButton({ pending, onConfirm }: { pending: boolean; onConfirm: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" onClick={() => setOpen(true)} disabled={pending}>
        {pending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-1 h-4 w-4" />}
        {pending ? m['admin.auth_providers.sync_pending']() : m['admin.auth_providers.sync_now']()}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{m['admin.auth_providers.confirm_title']()}</AlertDialogTitle>
            <AlertDialogDescription>{m['admin.auth_providers.confirm_body']()}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{m['common.cancel']()}</AlertDialogCancel>
            <AlertDialogAction onClick={onConfirm}>{m['admin.auth_providers.confirm_action']()}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

interface SyncRunResultPanelProps {
  result: SyncRunResult | null;
  pending: boolean;
  /** Called with the result's `next`; `''` means from the beginning. */
  onContinue: (after: string) => void;
}

function SyncRunResultPanel({ result, pending, onContinue }: SyncRunResultPanelProps) {
  return (
    <div className={result ? 'mt-4 space-y-4 rounded-md border p-4 text-sm' : undefined}>
      {/* Mounted before there is a result: a live region inserted together with its text may never be announced. */}
      <div role="status">
        {result && (
          <h3 className="font-medium">{result.next === null ? m['admin.auth_providers.result_complete']() : m['admin.auth_providers.result_partial']()}</h3>
        )}
      </div>
      {result && <SyncRunResultDetails result={result} pending={pending} onContinue={onContinue} />}
    </div>
  );
}

function SyncRunResultDetails({ result, pending, onContinue }: SyncRunResultPanelProps & { result: SyncRunResult }) {
  const { counts, deltas, departed, next } = result;
  return (
    <>
      <CountList
        title={m['admin.auth_providers.users_heading']()}
        items={[
          [m['admin.auth_providers.count_reconciled'](), counts.reconciled],
          [m['admin.auth_providers.count_changed'](), counts.changed],
          [m['admin.auth_providers.count_unchanged'](), counts.unchanged],
          [m['admin.auth_providers.count_failed'](), counts.failed],
          [m['admin.auth_providers.count_not_reached'](), counts.notReached],
        ]}
      />
      <CountList
        title={m['admin.auth_providers.deltas_heading']()}
        items={[
          [m['admin.auth_providers.delta_applied'](), deltas.applied],
          [m['admin.auth_providers.delta_pending'](), deltas.pending],
          [m['admin.auth_providers.delta_refused'](), deltas.refused],
          [m['admin.auth_providers.delta_not_settled'](), deltas.notSettled],
          [m['admin.auth_providers.delta_not_started'](), deltas.notStarted],
        ]}
      />
      {(deltas.refused > 0 || deltas.notSettled > 0) && (
        <p className="text-amber-700 dark:text-amber-300">
          {m['admin.auth_providers.unsettled_warning']()}{' '}
          <Link href="/admin/access" className="underline underline-offset-2 hover:no-underline">
            {m['admin.auth_providers.open_access_admin']()}
          </Link>
        </p>
      )}
      {deltas.notStarted > 0 && <p className="text-amber-700 dark:text-amber-300">{m['admin.auth_providers.not_started_warning']()}</p>}
      {departed.length > 0 && (
        <div className="space-y-2">
          <h4 className="font-medium">{m['admin.auth_providers.departed_heading']()}</h4>
          <p className="text-muted-foreground text-xs">{m['admin.auth_providers.departed_lead']()}</p>
          <ul className="divide-y rounded-md border">
            {departed.map((user) => (
              <li key={user.userId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <span className="break-all">
                  <Link href={`/admin/users?q=${encodeURIComponent(user.username)}`} className="font-medium underline underline-offset-2 hover:no-underline">
                    {user.username}
                  </Link>
                  <span className="text-muted-foreground ml-2">{user.name}</span>
                </span>
                <span className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
                  {user.status === UserStatusEnum.SUSPENDED && <span className="rounded-full border px-2 py-0.5">{m['admin.users.status_suspended']()}</span>}
                  {user.reason === 'left' ? m['admin.auth_providers.departed_left']() : m['admin.auth_providers.departed_required_role_missing']()}
                </span>
              </li>
            ))}
          </ul>
          {result.departedTruncated && <p className="text-muted-foreground text-xs">{m['admin.auth_providers.departed_truncated']()}</p>}
        </div>
      )}
      {next !== null && (
        <div className="space-y-2">
          {result.stoppedBy === 'rate-limited' && <p className="text-amber-700 dark:text-amber-300">{m['admin.auth_providers.rate_limited_note']()}</p>}
          <Button type="button" variant="outline" onClick={() => onContinue(next)} disabled={pending}>
            {pending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {m['admin.auth_providers.continue']()}
          </Button>
        </div>
      )}
    </>
  );
}

function CountList({ title, items }: { title: string; items: [label: string, value: number][] }) {
  return (
    <div className="space-y-1">
      <h4 className="font-medium">{title}</h4>
      <dl className="flex flex-wrap gap-x-5 gap-y-1">
        {items.map(([label, value]) => (
          <div key={label} className="flex gap-1.5">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
