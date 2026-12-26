'use client';

import * as m from '@paraglide/messages.js';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent } from '@/components/ui/card';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { useAdminPasswordSignIn, useAdminSecuritySettings } from '@/lib/use-admin-security';
import { LoginMethods } from './login-methods';
import { PasswordSignInCard } from './password-sign-in-card';
import { RegistrationForm } from './registration-form';
import { TwoFactorRequirementCard } from './two-factor-requirement-card';

/**
 * /admin/auth
 *
 * How people get in: the ways to sign in that are available now, who may
 * use a password, who may create an account, and whether a password sign-in needs two-step verification.
 * The registration settings are stored under `security:*` and served by
 * `/admin/security`; only their place in the UI is here.
 * Authorization (admin only) is already enforced by the surrounding (admin)
 * layout.
 */
export default function AdminAuthPage() {
  const { data, isLoading, error } = useAdminSecuritySettings();
  const { data: passwordSignIn } = useAdminPasswordSignIn();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{m['admin.nav_auth']()}</h1>
        <p className="text-muted-foreground mt-1 text-sm">{m['admin.auth.lead']()}</p>
      </div>

      <Card>
        <CardContent className="pt-6">
          <LoginMethods />
        </CardContent>
      </Card>

      <PasswordSignInCard />

      <Card>
        <CardContent className="pt-6">
          {isLoading && <LoadingSpinner />}

          {!isLoading && error && (
            <Alert variant="destructive">
              <AlertDescription>{error instanceof Error ? error.message : m['admin.auth.failed_to_load']()}</AlertDescription>
            </Alert>
          )}

          {!isLoading && !error && data && <RegistrationForm settings={data} adminsOnly={passwordSignIn?.scope === 'admins-only'} />}
        </CardContent>
      </Card>

      <TwoFactorRequirementCard />
    </div>
  );
}
