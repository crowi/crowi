'use client';

import type { RegistrationMode, SecuritySettings, UpdateSecuritySettingsRequest } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Save } from 'lucide-react';
import { useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useUpdateAdminSecuritySettings } from '@/lib/use-admin-security';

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

/**
 * Convert the textarea string into the array shape expected by the API.
 *
 * Mirrors the legacy server-side `normalizeCRLFFilter` + `stringToArrayFilter`
 * logic at the client boundary: the API contract requires `string[]`, and we
 * own the textarea-to-array conversion. The server still defensively trims /
 * drops empty entries, but doing it here keeps the request body clean and
 * allows immediate UI echoing of the persisted shape.
 */
const parseWhiteList = (raw: string): string[] => {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
};

const formatWhiteList = (list: string[]): string => list.join('\n');

type FormData = {
  registrationMode: RegistrationMode;
  registrationWhiteListRaw: string;
};

const toFormData = (settings: SecuritySettings): FormData => ({
  registrationMode: settings.registrationMode,
  registrationWhiteListRaw: formatWhiteList(settings.registrationWhiteList),
});

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((value, index) => value === b[index]);

/** Only the fields that differ from the last-known server state are sent, as in the security form. */
const buildChanges = (formData: FormData, baseline: FormData): UpdateSecuritySettingsRequest => {
  const changes: UpdateSecuritySettingsRequest = {};
  if (formData.registrationMode !== baseline.registrationMode) changes.registrationMode = formData.registrationMode;
  const whiteList = parseWhiteList(formData.registrationWhiteListRaw);
  if (!sameList(whiteList, parseWhiteList(baseline.registrationWhiteListRaw))) changes.registrationWhiteList = whiteList;
  return changes;
};

/** Who may create an account. Applies to sign-up with a password and to a first sign-in with an external account alike. */
export function RegistrationForm({ settings }: { settings: SecuritySettings }) {
  const [formData, setFormData] = useState<FormData>(() => toFormData(settings));
  // The comparison source for "what changed"; replaced only by a successful save.
  const [baseline, setBaseline] = useState<FormData>(() => toFormData(settings));
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const updateSettings = useUpdateAdminSecuritySettings();
  const isPending = updateSettings.isPending;
  const changes = buildChanges(formData, baseline);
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
