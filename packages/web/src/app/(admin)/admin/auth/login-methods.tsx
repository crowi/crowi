'use client';

import * as m from '@paraglide/messages.js';
import Link from 'next/link';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { useAuthProviders } from '@/lib/use-auth-providers';

/**
 * The ways to sign in that the login screen offers now. Read-only: a provider
 * is listed once its plugin has complete credentials, which are edited on the
 * plugin's own settings page.
 */
export function LoginMethods() {
  const { data: providers, isLoading, error } = useAuthProviders();

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">{m['admin.auth.section_methods_heading']()}</h2>
        <p className="text-muted-foreground text-sm">{m['admin.auth.section_methods_lead']()}</p>
      </div>

      <ul className="divide-y rounded-md border text-sm">
        <li className="px-4 py-3">{m['admin.auth.method_password']()}</li>
        {providers?.map((provider) => (
          <li key={provider.name} className="px-4 py-3 wrap-anywhere">
            {provider.buttonLabel}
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
    </section>
  );
}
