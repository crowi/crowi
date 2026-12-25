import { Suspense } from 'react';
import { ConfirmEmailForm } from './confirm-form';
import * as m from '@paraglide/messages.js';
import { initRequestLocale } from '@/lib/request-locale';

export async function generateMetadata() {
  await initRequestLocale();
  return { title: m['meta.confirm_email.title'](), description: m['meta.confirm_email.description']() };
}

export default function ConfirmEmailPage() {
  return (
    <div className="bg-crowi-login min-h-screen flex flex-col items-center justify-center p-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <img src="/logo/500w-inverse.png" width={250} alt="Crowi" className="mx-auto mb-6" />
        </div>
        <Suspense>
          <ConfirmEmailForm />
        </Suspense>
      </div>
    </div>
  );
}
