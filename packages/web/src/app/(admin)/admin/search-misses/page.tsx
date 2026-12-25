import { SearchMissesForm } from '@/components/admin/search-misses-form';
import * as m from '@paraglide/messages.js';

/** Static segment: wins over the catch-all `[section]` placeholder for `/admin/search-misses`. */
export default function AdminSearchMissesPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{m['admin.search_misses.heading']()}</h1>
        <p className="text-muted-foreground mt-1 text-sm">{m['admin.search_misses.lead']()}</p>
      </div>

      <SearchMissesForm />
    </div>
  );
}
