import { Suspense } from 'react';
import { FederatedRegisterForm } from './federated-register-form';
import { FederatedRegisterFormFallback } from './federated-register-form-fallback';
import * as m from '@paraglide/messages.js';
import { initRequestLocale } from '@/lib/request-locale';

export async function generateMetadata() {
  await initRequestLocale();
  return { title: m['meta.register.title'](), description: m['meta.register.description']() };
}

export default function FederatedRegisterPage() {
  return (
    <div className="bg-crowi-login min-h-screen flex flex-col items-center justify-center p-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <img src="/logo/500w-inverse.png" width={250} alt="Crowi" className="mx-auto mb-6" />
        </div>

        <Suspense fallback={<FederatedRegisterFormFallback />}>
          <FederatedRegisterForm />
        </Suspense>
      </div>
    </div>
  );
}
