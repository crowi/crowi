'use client';

import type { PasswordSignInScope, PasswordSignInStatusResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useId, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { useAdminPasswordSignIn, useUpdateAdminPasswordSignIn } from '@/lib/use-admin-security';

const OPTIONS: { value: PasswordSignInScope; label: () => string }[] = [
  { value: 'all', label: () => m['admin.auth.password_sign_in_all']() },
  { value: 'admins-only', label: () => m['admin.auth.password_sign_in_admins_only']() },
];

/**
 * Who may sign in with a password. Limiting it to administrators has conditions, so that none of them is locked out;
 * going back to everyone, and saving the current value again, have none.
 */
export function PasswordSignInCard() {
  const { data, isLoading, error } = useAdminPasswordSignIn();
  const update = useUpdateAdminPasswordSignIn();

  const body = () => {
    if (isLoading) return <LoadingSpinner />;
    if (!data) {
      // A stored value that cannot be read is put right by saving "everyone".
      return (
        <div className="space-y-4">
          <Alert variant="destructive">
            <AlertDescription>{error instanceof Error ? error.message : m['admin.auth.failed_to_load']()}</AlertDescription>
          </Alert>
          {update.error && (
            <Alert variant="destructive">
              <AlertDescription>{update.error.message}</AlertDescription>
            </Alert>
          )}
          <Button type="button" variant="outline" disabled={update.isPending} onClick={() => update.mutate('all')}>
            {m['admin.auth.password_sign_in_back_to_all']()}
          </Button>
        </div>
      );
    }
    return <ScopeForm key={data.scope} status={data} update={update} />;
  };

  return (
    <Card>
      <CardContent className="space-y-4 pt-6">
        <div>
          <h2 className="text-lg font-semibold">{m['admin.auth.password_sign_in_heading']()}</h2>
          <p className="text-muted-foreground text-sm">{m['admin.auth.password_sign_in_lead']()}</p>
        </div>
        {body()}
      </CardContent>
    </Card>
  );
}

function ScopeForm({ status, update }: { status: PasswordSignInStatusResponse; update: ReturnType<typeof useUpdateAdminPasswordSignIn> }) {
  const id = useId();
  const [scope, setScope] = useState<PasswordSignInScope>(status.scope);
  const { canEnable, hasUsableProvider, passkeyAvailable, adminsWithoutPassword, canSendPasswordReset, usersWithoutSignInMethod } = status;
  const blocked = scope === 'admins-only' && status.scope === 'all' && !canEnable;
  const limited = status.scope === 'admins-only';

  const warnings = [
    !hasUsableProvider && !passkeyAvailable && !limited && m['admin.auth.password_sign_in_blocked'](),
    limited && !hasUsableProvider && passkeyAvailable && m['admin.auth.password_sign_in_no_provider'](),
    limited && !hasUsableProvider && !passkeyAvailable && m['admin.auth.password_sign_in_nothing_usable'](),
    adminsWithoutPassword > 0 && m['admin.auth.password_sign_in_admins_without_password']({ count: adminsWithoutPassword }),
    !canSendPasswordReset && m['admin.auth.password_sign_in_no_reset_mail'](),
  ].filter((text) => text !== false);

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!blocked) update.mutate(scope);
      }}
    >
      <fieldset className="space-y-2" disabled={update.isPending}>
        <legend className="sr-only">{m['admin.auth.password_sign_in_heading']()}</legend>
        {OPTIONS.map(({ value, label }) => (
          <label key={value} className="flex cursor-pointer items-start gap-2 text-sm">
            <input
              type="radio"
              name={id}
              value={value}
              className="accent-primary mt-0.5 h-4 w-4 shrink-0"
              checked={scope === value}
              onChange={() => {
                setScope(value);
                update.reset();
              }}
            />
            <span className="min-w-0 break-words">{label()}</span>
          </label>
        ))}
      </fieldset>
      <p className="text-sm break-words">{m['admin.auth.password_sign_in_count']({ count: usersWithoutSignInMethod })}</p>
      {warnings.map((text) => (
        <Alert key={text}>
          <AlertDescription>{text}</AlertDescription>
        </Alert>
      ))}
      {update.error && (
        <Alert variant="destructive">
          <AlertDescription>{update.error.message}</AlertDescription>
        </Alert>
      )}
      {update.isSuccess && (
        <Alert>
          <AlertDescription>{m['admin.auth.success_saved']()}</AlertDescription>
        </Alert>
      )}
      <div className="flex justify-end">
        <Button type="submit" disabled={update.isPending || blocked}>
          {update.isPending ? m['admin.common.submit_pending']() : m['admin.common.submit']()}
        </Button>
      </div>
    </form>
  );
}
