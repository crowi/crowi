'use client';

import type { AuthProvider } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import Link from 'next/link';
import { useState } from 'react';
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
} from '@/components/ui/alert-dialog';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { Switch } from '@/components/ui/switch';
import { AuthProviderRequestError, useAdminAuthProviders, useSetAuthProviderEnabled } from '@/lib/use-admin-auth-providers';
import { usePasskeyCapability } from '@/lib/use-passkeys';

/**
 * The ways to sign in to this wiki. Every registered external provider is listed, set up or not, with its
 * switch; its credentials are edited on the plugin's own settings page.
 */
export function LoginMethods() {
  const { data, isLoading, error, refetch } = useAdminAuthProviders();
  // What the server says about the wiki, not what this browser or address can do.
  const { capability } = usePasskeyCapability();
  const setEnabled = useSetAuthProviderEnabled();
  // Kept after closing, so the dialog's close animation still has its text.
  const [confirming, setConfirming] = useState<{ name: string; open: boolean } | null>(null);
  const target = data?.items.find((provider) => provider.name === confirming?.name);
  const adminsOnly = data?.passwordSignInScope === 'admins-only';
  // The last usable external account cannot be switched off then, and what gets it unstuck is on this page.
  const lastWhileAdminsOnly = adminsOnly && setEnabled.error instanceof AuthProviderRequestError && setEnabled.error.code === 'NO_USABLE_PROVIDER';

  const toggle = (provider: AuthProvider, enabled: boolean) => {
    setEnabled.reset();
    if (enabled) {
      setEnabled.mutate({ name: provider.name, enabled: true });
      return;
    }
    // The counts in the question have to be current.
    void refetch();
    setConfirming({ name: provider.name, open: true });
  };

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">{m['admin.auth.section_methods_heading']()}</h2>
        <p className="text-muted-foreground text-sm">{m['admin.auth.section_methods_lead']()}</p>
      </div>

      {setEnabled.error && (
        <Alert variant="destructive">
          <AlertDescription>{lastWhileAdminsOnly ? m['admin.auth.disable_last_while_admins_only']() : setEnabled.error.message}</AlertDescription>
        </Alert>
      )}

      <ul className="divide-y rounded-md border text-sm">
        <li className="px-4 py-3">{m['admin.auth.method_password']()}</li>
        {capability?.available && <li className="px-4 py-3">{m['admin.auth.method_passkey']()}</li>}
        {data?.items.map((provider) => (
          <li key={provider.name} className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0 wrap-anywhere">
              <div>{provider.buttonLabel}</div>
              {!provider.configured && (
                <div className="text-muted-foreground text-xs">
                  {m['admin.auth.provider_unconfigured']()}{' '}
                  <Link href={`/admin/plugins/edit?name=${encodeURIComponent(provider.plugin)}`} className="text-primary underline underline-offset-2">
                    {m['admin.auth.methods_plugins_link']()}
                  </Link>
                </div>
              )}
            </div>
            <Switch
              checked={provider.enabled}
              disabled={setEnabled.isPending}
              aria-label={m['admin.auth.provider_switch_label']({ provider: provider.buttonLabel })}
              onCheckedChange={(enabled) => toggle(provider, enabled)}
            />
          </li>
        ))}
      </ul>

      {isLoading && <LoadingSpinner />}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error.message}</AlertDescription>
        </Alert>
      )}

      <p className="text-muted-foreground text-xs">
        {m['admin.auth.methods_help']()}{' '}
        <Link href="/admin/plugins" className="text-primary underline underline-offset-2">
          {m['admin.auth.methods_plugins_link']()}
        </Link>
      </p>

      <AlertDialog open={confirming?.open ?? false} onOpenChange={(open) => !open && setConfirming((prev) => prev && { ...prev, open: false })}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="wrap-anywhere">{m['admin.auth.disable_title']({ provider: target?.buttonLabel ?? '' })}</AlertDialogTitle>
            <AlertDialogDescription>
              {m['admin.auth.disable_body']()}
              {target && target.linkedUsers > 0 && (
                <span className="mt-2 block">
                  {m['admin.auth.disable_linked']({ count: target.linkedUsers })}
                  {adminsOnly ? (
                    <AdminsOnlyConsequences
                      target={target}
                      otherProvider={data.items.some((provider) => provider.name !== target.name && provider.enabled && provider.configured)}
                      passkeyAvailable={data.passkeyAvailable}
                      canSendPasswordReset={data.canSendPasswordReset}
                    />
                  ) : (
                    target.usersWithoutOtherSignIn > 0 && (
                      <>
                        {' '}
                        {m['admin.auth.disable_without_other']({ count: target.usersWithoutOtherSignIn })}{' '}
                        {data?.canSendPasswordReset ? m['admin.auth.disable_recoverable']() : m['admin.auth.disable_stranded']()}
                      </>
                    )
                  )}
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{m['common.cancel']()}</AlertDialogCancel>
            <AlertDialogAction onClick={() => confirming && setEnabled.mutate({ name: confirming.name, enabled: false })}>
              {m['admin.auth.disable_confirm']()}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

/** What switching a provider off does while only administrators may use a password. */
function AdminsOnlyConsequences({
  target,
  otherProvider,
  passkeyAvailable,
  canSendPasswordReset,
}: {
  target: AuthProvider;
  otherProvider: boolean;
  passkeyAvailable: boolean;
  canSendPasswordReset: boolean;
}) {
  const recoverable = canSendPasswordReset && (passkeyAvailable || otherProvider);
  return (
    <>
      {target.usersWithoutOtherSignIn > 0 && (
        <span className="mt-2 block">
          {m['admin.auth.disable_no_way_in']({ count: target.usersWithoutOtherSignIn })}
          {otherProvider && <> {m['admin.auth.disable_no_way_in_other_provider']()}</>}
          <span className="block">{recoverable ? m['admin.auth.disable_recoverable_setup']() : m['admin.auth.disable_stranded']()}</span>
        </span>
      )}
      {target.usersNeedingSetup > 0 && <span className="mt-2 block">{m['admin.auth.disable_needs_setup']({ count: target.usersNeedingSetup })}</span>}
    </>
  );
}
