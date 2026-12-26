import { WikiGuidelinesForm } from '@/components/admin/wiki-guidelines-form';
import { initRequestLocale } from '@/lib/request-locale';
import * as m from '@paraglide/messages.js';

/** Static segment: wins over the catch-all `[section]` placeholder for `/admin/wiki-guidelines`. */
export default async function AdminWikiGuidelinesPage() {
  await initRequestLocale();
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{m['admin.wiki_guidelines.heading']()}</h1>
        <p className="text-muted-foreground mt-1 text-sm">{m['admin.wiki_guidelines.lead']()}</p>
      </div>

      <WikiGuidelinesForm />
    </div>
  );
}
