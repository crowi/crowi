'use client';

import type { RegistrationMethods, RegistrationMode, SecuritySettings, UpdateSecuritySettingsRequest } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Save } from 'lucide-react';
import { useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { formatLineList, parseLineList, sameList } from '@/lib/line-list';
import { useUpdateAdminSecuritySettings } from '@/lib/use-admin-security';
import { useAuthProviders } from '@/lib/use-auth-providers';

/**
 * Display labels for the registrationMode enum.
 *
 * Note the historical typo: the wire value 'Resricted' (sic) is shown to
 * users as 'Restricted' (correct spelling). The mismatch is contained
 * entirely in the UI; the API still accepts and persists the legacy spelling
 * to avoid a data migration. See packages/api-contract/src/schemas/admin/security.ts.
 */
const REGISTRATION_MODE_OPTIONS: { value: RegistrationMode; label: () => string; description: () => string }[] = [
  { value: 'Open', label: () => m['admin.security.mode_open_label'](), description: () => m['admin.security.mode_open_description']() },
  { value: 'Resricted', label: () => m['admin.security.mode_restricted_label'](), description: () => m['admin.security.mode_restricted_description']() },
  { value: 'Closed', label: () => m['admin.security.mode_closed_label'](), description: () => m['admin.security.mode_closed_description']() },
];

type FormData = {
  registrationMode: RegistrationMode;
  registrationMethods: RegistrationMethods;
  registrationWhiteListRaw: string;
};

const toFormData = (settings: SecuritySettings): FormData => ({
  registrationMode: settings.registrationMode,
  registrationMethods: settings.registrationMethods,
  registrationWhiteListRaw: formatLineList(settings.registrationWhiteList),
});

/** Only the fields that differ from the last-known server state are sent, as in the security form. */
const buildChanges = (formData: FormData, baseline: FormData): UpdateSecuritySettingsRequest => {
  const changes: UpdateSecuritySettingsRequest = {};
  if (formData.registrationMode !== baseline.registrationMode) changes.registrationMode = formData.registrationMode;
  if (formData.registrationMethods !== baseline.registrationMethods) changes.registrationMethods = formData.registrationMethods;
  const whiteList = parseLineList(formData.registrationWhiteListRaw);
  if (!sameList(whiteList, parseLineList(baseline.registrationWhiteListRaw))) changes.registrationWhiteList = whiteList;
  return changes;
};

/** Who may create an account. Applies to sign-up with a password and to a first sign-in with an external account alike. */
export function RegistrationForm({ settings, adminsOnly = false }: { settings: SecuritySettings; adminsOnly?: boolean }) {
  const [formData, setFormData] = useState<FormData>(() => toFormData(settings));
  // The comparison source for "what changed"; replaced only by a successful save.
  const [baseline, setBaseline] = useState<FormData>(() => toFormData(settings));
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // Limiting password sign-in changes this setting elsewhere on the page.
  const [seenMethods, setSeenMethods] = useState(settings.registrationMethods);
  if (seenMethods !== settings.registrationMethods) {
    setSeenMethods(settings.registrationMethods);
    setFormData((prev) => ({ ...prev, registrationMethods: settings.registrationMethods }));
    setBaseline((prev) => ({ ...prev, registrationMethods: settings.registrationMethods }));
  }

  const updateSettings = useUpdateAdminSecuritySettings();
  const isPending = updateSettings.isPending;
  // While only administrators may use a password, the methods are not this form's to change.
  const changes = buildChanges(adminsOnly ? { ...formData, registrationMethods: baseline.registrationMethods } : formData, baseline);
  const isDirty = Object.keys(changes).length > 0;

  const edit = (patch: Partial<FormData>) => {
    setFormData((prev) => ({ ...prev, ...patch }));
    setError(null);
    setSaved(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isDirty || isPending) return;
    setError(null);
    setSaved(false);

    try {
      // The server trims and drops empty entries; show what it stored.
      const next = toFormData(await updateSettings.mutateAsync(changes));
      setFormData(next);
      setBaseline(next);
      setSaved(true);
    } catch (err) {
      // Input and baseline stay as the admin left them so the same changes can be re-sent.
      setError(err instanceof Error ? err.message : m['admin.auth.failed_to_save']());
    }
  };

  // The public list is exactly the providers a visitor can use.
  const { data: providers } = useAuthProviders();
  const noneUsable = providers?.length === 0;
  const someUsable = Boolean(providers?.length);
  const openToAnyExternal = someUsable && formData.registrationMode === 'Open' && parseLineList(formData.registrationWhiteListRaw).length === 0;

  const currentModeOption = REGISTRATION_MODE_OPTIONS.find((option) => option.value === formData.registrationMode);

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {saved && (
        <Alert>
          <AlertDescription>{m['admin.auth.success_saved']()}</AlertDescription>
        </Alert>
      )}

      <section className="space-y-4">
        <div>
          <h2 className="text-lg font-semibold">{m['admin.security.section_registration_heading']()}</h2>
          <p className="text-muted-foreground text-sm">{m['admin.security.section_registration_lead']()}</p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="registrationMode">{m['admin.security.field_registration_mode']()}</Label>
          <Select
            value={formData.registrationMode}
            onValueChange={(value: RegistrationMode) => edit({ registrationMode: value })}
            name="registrationMode"
            disabled={isPending}
          >
            <SelectTrigger id="registrationMode" className="w-full" aria-describedby="registrationMode-help">
              <SelectValue placeholder={m['admin.security.field_registration_mode_placeholder']()} />
            </SelectTrigger>
            <SelectContent>
              {REGISTRATION_MODE_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label()}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {currentModeOption && (
            <p id="registrationMode-help" className="text-xs text-muted-foreground">
              {currentModeOption.description()}
            </p>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="registrationMethods">{m['admin.auth.field_registration_methods']()}</Label>
          <Select
            value={adminsOnly ? 'external-only' : formData.registrationMethods}
            onValueChange={(value: RegistrationMethods) => edit({ registrationMethods: value })}
            name="registrationMethods"
            disabled={isPending || adminsOnly}
          >
            <SelectTrigger id="registrationMethods" className="w-full text-left whitespace-normal data-[size=default]:h-auto data-[size=default]:min-h-9">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{m['admin.auth.registration_methods_all']()}</SelectItem>
              <SelectItem value="external-only" disabled={!someUsable}>
                {m['admin.auth.registration_methods_external']()}
              </SelectItem>
            </SelectContent>
          </Select>
          {adminsOnly && <p className="text-xs text-muted-foreground">{m['errors.password_sign_in_admins_only']()}</p>}
          {noneUsable &&
            (baseline.registrationMethods === 'external-only' ? (
              <Alert variant="destructive">
                <AlertDescription>{m['admin.auth.external_only_broken']()}</AlertDescription>
              </Alert>
            ) : (
              <p className="text-xs text-muted-foreground">{m['admin.auth.external_only_unavailable']()}</p>
            ))}
          {openToAnyExternal && (
            <Alert>
              <AlertDescription>{m['admin.auth.open_to_any_external']()}</AlertDescription>
            </Alert>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="registrationWhiteListRaw">{m['admin.security.field_whitelist_label']()}</Label>
          <Textarea
            id="registrationWhiteListRaw"
            name="registrationWhiteListRaw"
            value={formData.registrationWhiteListRaw}
            onChange={(e) => edit({ registrationWhiteListRaw: e.target.value })}
            placeholder={m['admin.security.field_whitelist_placeholder']()}
            rows={6}
            aria-describedby="registrationWhiteListRaw-help"
            disabled={isPending}
          />
          <p id="registrationWhiteListRaw-help" className="text-xs text-muted-foreground">
            {m['admin.security.field_whitelist_help']()}
          </p>
        </div>
      </section>

      <div className="flex justify-end">
        <Button type="submit" size="lg" disabled={isPending || !isDirty}>
          <Save className="mr-2" />
          {isPending ? m['admin.common.submit_pending']() : m['admin.common.submit']()}
        </Button>
      </div>
    </form>
  );
}
