import { Suspense } from 'react';
import { LoginPreferences } from '@/components/login-preferences';
import { LoginCompleteForm } from './login-complete-form';
import * as m from '@paraglide/messages.js';
import { initRequestLocale } from '@/lib/request-locale';

export async function generateMetadata() {
  await initRequestLocale();
  return { title: m['meta.login.title'](), description: m['meta.login.description']() };
}

export default async function LoginCompletePage({ searchParams }: { searchParams: Promise<{ continue?: string | string[] }> }) {
  return (
    <div className="bg-crowi-login relative min-h-screen flex flex-col items-center justify-center px-4 pt-16 pb-4 sm:pb-16">
      <LoginPreferences continueTo={(await searchParams).continue} />
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <img src="/logo/500w-inverse.png" width={250} alt="Crowi" className="mx-auto mb-6" />
        </div>

        {/* `useSearchParams` in the client component below requires a
            Suspense boundary — the `code` only exists at request time. */}
        <Suspense fallback={<div className="bg-card rounded-lg shadow-2xl p-6 h-32 animate-pulse" />}>
          <LoginCompleteForm />
        </Suspense>
      </div>
    </div>
  );
}
