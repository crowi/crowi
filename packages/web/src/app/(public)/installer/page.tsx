import { InstallerForm } from './installer-form';
import * as m from '@paraglide/messages.js';
import { initRequestLocale } from '@/lib/request-locale';

export async function generateMetadata() {
  await initRequestLocale();
  return { title: m['meta.installer.title'](), description: m['meta.installer.description']() };
}

export default async function InstallerPage() {
  await initRequestLocale();
  return (
    <div className="bg-crowi-login min-h-screen flex flex-col items-center justify-center p-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <img src="/logo/500w-inverse.png" width={250} alt="Crowi" className="mx-auto mb-6" />
          <h1 className="text-2xl font-semibold text-white drop-shadow-md">{m['installer.heading']()}</h1>
        </div>

        <InstallerForm />
      </div>
    </div>
  );
}
