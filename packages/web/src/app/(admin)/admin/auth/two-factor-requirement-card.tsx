'use client';

import type { TwoFactorRequirementConditions } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { CircleCheck, CircleX } from 'lucide-react';
import { useId, useState } from 'react';
import { RecentSignIn } from '@/components/recent-sign-in';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { Switch } from '@/components/ui/switch';
import { useTwoFactorRequirement, useUpdateTwoFactorRequirement } from '@/lib/use-admin-security';
import { useAuth } from '@/lib/use-auth';

/** In the order the list is shown. */
const CONDITIONS: { name: keyof TwoFactorRequirementConditions; label: () => string }[] = [
  { name: 'encryption', label: () => m['admin.auth.two_factor_condition_encryption']() },
  { name: 'twoFactor', label: () => m['admin.auth.two_factor_condition_own']() },
  { name: 'backupCodes', label: () => m['admin.auth.two_factor_condition_backup']() },
  { name: 'recentSignIn', label: () => m['admin.auth.two_factor_condition_recent']() },
];

/**
 * Whether people who sign in with a password must use two-step verification. Turning it on has conditions, so that the
 * one doing it cannot be locked out; turning it off has none.
 */
export function TwoFactorRequirementCard() {
  const id = useId();
  const { data, isLoading, error, refetch } = useTwoFactorRequirement();
  const update = useUpdateTwoFactorRequirement();
  const { user } = useAuth();
  const [signingIn, setSigningIn] = useState(false);

  const signedInAgain = () => {
    setSigningIn(false);
    update.reset();
    void refetch();
  };

  const body = () => {
    if (isLoading) return <LoadingSpinner />;
    if (!data) {
      return (
        <Alert variant="destructive">
          <AlertDescription>{error instanceof Error ? error.message : m['admin.auth.failed_to_load']()}</AlertDescription>
        </Alert>
      );
    }
    const { required, conditions, usersToBeAsked } = data;
    // A recent sign-in is the one condition that can be met right here.
    const blocked = !required && CONDITIONS.some(({ name }) => name !== 'recentSignIn' && !conditions[name]);
    const toggle = (next: boolean) => {
      if (next && !conditions.recentSignIn) setSigningIn(true);
      else update.mutate(next);
    };

    return (
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <Switch id={id} checked={required} disabled={blocked || update.isPending} onCheckedChange={toggle} />
          <div className="min-w-0 space-y-1">
            <Label htmlFor={id}>{m['admin.auth.two_factor_switch']()}</Label>
            <p className="text-muted-foreground text-sm">{m['admin.auth.two_factor_switch_description']()}</p>
          </div>
        </div>

        {update.error && (
          <Alert variant="destructive">
            <AlertDescription>{update.error.message}</AlertDescription>
          </Alert>
        )}

        {!required && (
          <div className="space-y-2">
            <h3 className="text-sm font-medium">{m['admin.auth.two_factor_conditions_heading']()}</h3>
            <ul className="space-y-2 text-sm">
              {CONDITIONS.map(({ name, label }) => (
                <li key={name} className="flex items-start gap-2">
                  {conditions[name] ? (
                    <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                  ) : (
                    <CircleX className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                  )}
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="break-words">{label()}</span>
                    <span className="text-muted-foreground">
                      {conditions[name] ? m['admin.auth.two_factor_condition_met']() : m['admin.auth.two_factor_condition_unmet']()}
                    </span>
                    {name === 'recentSignIn' && !conditions[name] && (
                      <Button type="button" variant="outline" size="sm" onClick={() => setSigningIn(true)}>
                        {m['admin.auth.two_factor_sign_in_again']()}
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        <p className="text-sm">{m['admin.auth.two_factor_users_to_be_asked']({ count: usersToBeAsked })}</p>
        <p className="text-muted-foreground text-sm">{m['admin.auth.two_factor_way_back']()}</p>
      </div>
    );
  };

  return (
    <Card>
      <CardContent className="pt-6">
        {body()}
        <Dialog open={signingIn} onOpenChange={setSigningIn}>
          <DialogContent className="max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{m['admin.auth.two_factor_sign_in_again']()}</DialogTitle>
              <DialogDescription className="break-all">{m['admin.auth.two_factor_sign_in_again_lead']({ email: user?.email ?? '' })}</DialogDescription>
            </DialogHeader>
            {user && <RecentSignIn ownerId={user.id} currentEmail={user.email ?? ''} onSignedIn={signedInAgain} onCancel={() => setSigningIn(false)} />}
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}
