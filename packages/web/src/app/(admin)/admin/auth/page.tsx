'use client';

import * as m from '@paraglide/messages.js';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent } from '@/components/ui/card';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { useAdminSecuritySettings } from '@/lib/use-admin-security';
import { LoginMethods } from './login-methods';
import { RegistrationForm } from './registration-form';

/**
 * /admin/auth
 *
 * How people get in: the ways to sign in that are available now, and who may
 * create an account. The registration settings are stored under `security:*`
 * and served by `/admin/security`; only their place in the UI is here.
 * Authorization (admin only) is already enforced by the surrounding (admin)
 * layout.
 */
export default function AdminAuthPage() {
  const { data, isLoading, error } = useAdminSecuritySettings();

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

      <Card>
        <CardContent className="pt-6">
          {isLoading && <LoadingSpinner />}

          {!isLoading && error && (
            <Alert variant="destructive">
              <AlertDescription>{error instanceof Error ? error.message : m['admin.auth.failed_to_load']()}</AlertDescription>
            </Alert>
          )}

          {!isLoading && !error && data && <RegistrationForm settings={data} />}
        </CardContent>
      </Card>
    </div>
  );
}
