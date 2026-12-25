'use client';

import { useState } from 'react';
import { Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { formatLineList, parseLineList, sameList } from '@/lib/line-list';
import { useUpdateAdminSecuritySettings } from '@/lib/use-admin-security';
import type { SecuritySettings, UpdateSecuritySettingsRequest } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';

interface SecurityFormProps {
  settings: SecuritySettings;
}

type FormData = {
  linkCardEnabled: boolean;
  htmlSanitizationEnabled: boolean;
  trustedProxyCidrsRaw: string;
};

// An API that predates the setting omits it; the instance default is ON.
const toFormData = (settings: SecuritySettings): FormData => ({
  linkCardEnabled: settings.linkCardEnabled,
  htmlSanitizationEnabled: (settings as Partial<SecuritySettings>).htmlSanitizationEnabled ?? true,
  trustedProxyCidrsRaw: formatLineList((settings as Partial<SecuritySettings>).trustedProxyCidrs ?? []),
});

/**
 * Only the fields that differ from the last-known server state are sent. The
 * settings query is cached (no refetch on focus), so re-sending an untouched
 * field would roll back another admin's change to it.
 */
const buildChanges = (formData: FormData, baseline: FormData): UpdateSecuritySettingsRequest => {
  const changes: UpdateSecuritySettingsRequest = {};
  if (formData.linkCardEnabled !== baseline.linkCardEnabled) changes.linkCardEnabled = formData.linkCardEnabled;
  if (formData.htmlSanitizationEnabled !== baseline.htmlSanitizationEnabled) changes.htmlSanitizationEnabled = formData.htmlSanitizationEnabled;
  const trustedProxyCidrs = parseLineList(formData.trustedProxyCidrsRaw);
  if (!sameList(trustedProxyCidrs, parseLineList(baseline.trustedProxyCidrsRaw))) changes.trustedProxyCidrs = trustedProxyCidrs;
  return changes;
};

export function SecurityForm({ settings }: SecurityFormProps) {
  const [formData, setFormData] = useState<FormData>(() => toFormData(settings));
  // The comparison source for "what changed"; replaced only by a successful save.
  const [baseline, setBaseline] = useState<FormData>(() => toFormData(settings));
  const [errors, setErrors] = useState<string[]>([]);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const updateSettings = useUpdateAdminSecuritySettings();
  const isPending = updateSettings.isPending;
  const changes = buildChanges(formData, baseline);
  const isDirty = Object.keys(changes).length > 0;

  const handleTrustedProxyCidrsChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setFormData((prev) => ({ ...prev, trustedProxyCidrsRaw: e.target.value }));
    setErrors([]);
    setSuccessMessage(null);
  };

  const handleLinkCardEnabledChange = (checked: boolean) => {
    setFormData((prev) => ({ ...prev, linkCardEnabled: checked }));
    setErrors([]);
    setSuccessMessage(null);
  };

  const handleHtmlSanitizationEnabledChange = (checked: boolean) => {
    setFormData((prev) => ({ ...prev, htmlSanitizationEnabled: checked }));
    setErrors([]);
    setSuccessMessage(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isDirty || isPending) return;
    setErrors([]);
    setSuccessMessage(null);

    try {
      // The server trims and drops empty entries; show what it stored.
      const next = toFormData(await updateSettings.mutateAsync(changes));
      setFormData(next);
      setBaseline(next);
      setSuccessMessage(m['admin.security.success_saved']());
    } catch (err) {
      // Input and baseline stay as the admin left them so the same changes can be re-sent.
      setErrors([err instanceof Error ? err.message : m['admin.security.failed_to_save']()]);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      {errors.length > 0 && (
        <Alert variant="destructive">
          <AlertDescription>
            <ul className="list-disc list-inside space-y-1">
              {errors.map((error, index) => (
                <li key={index}>{error}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {successMessage && (
        <Alert>
          <AlertDescription>{successMessage}</AlertDescription>
        </Alert>
      )}

      <section className="space-y-4">
        <div>
          <h2 className="text-lg font-semibold">{m['admin.security.section_link_card_heading']()}</h2>
          <p className="text-muted-foreground text-sm">{m['admin.security.section_link_card_lead']()}</p>
        </div>

        <div className="flex items-start gap-3">
          <Switch id="linkCardEnabled" checked={formData.linkCardEnabled} onCheckedChange={handleLinkCardEnabledChange} disabled={isPending} />
          <div className="space-y-1">
            <Label htmlFor="linkCardEnabled" className="text-sm font-medium">
              {m['admin.security.field_link_card_label']()}
            </Label>
            <p className="text-muted-foreground text-xs">{m['admin.security.field_link_card_help']()}</p>
          </div>
        </div>
      </section>

      <section className="space-y-4">
        <div>
          <h2 className="text-lg font-semibold">{m['admin.security.section_html_sanitization_heading']()}</h2>
          <p className="text-muted-foreground text-sm">{m['admin.security.html_sanitization_activation_help']()}</p>
        </div>

        <div className="flex items-start gap-3">
          <Switch
            id="htmlSanitizationEnabled"
            checked={formData.htmlSanitizationEnabled}
            onCheckedChange={handleHtmlSanitizationEnabledChange}
            disabled={isPending}
          />
          <div className="space-y-1">
            <Label htmlFor="htmlSanitizationEnabled" className="text-sm font-medium">
              {m['admin.security.field_html_sanitization_label']()}
            </Label>
            <p className="text-muted-foreground text-xs">{m['admin.security.field_html_sanitization_help']()}</p>
            <div className="pt-1 text-muted-foreground text-xs">
              <p className="font-medium">{m['admin.security.html_sanitization_caveats_heading']()}</p>
              <ul className="mt-1 list-disc space-y-1 pl-4">
                <li>{m['admin.security.html_sanitization_caveat_never_shown']()}</li>
                <li>{m['admin.security.html_sanitization_caveat_css_spoofing']()}</li>
                <li>{m['admin.security.html_sanitization_caveat_css_limits']()}</li>
                <li>{m['admin.security.html_sanitization_caveat_iframe']()}</li>
                <li>{m['admin.security.html_sanitization_caveat_no_framing']()}</li>
              </ul>
            </div>
          </div>
        </div>
      </section>

      <section className="space-y-2">
        <Label htmlFor="trustedProxyCidrsRaw">{m['admin.security.field_trusted_proxy_cidrs_label']()}</Label>
        <Textarea
          id="trustedProxyCidrsRaw"
          name="trustedProxyCidrsRaw"
          value={formData.trustedProxyCidrsRaw}
          onChange={handleTrustedProxyCidrsChange}
          placeholder={m['admin.security.field_trusted_proxy_cidrs_placeholder']()}
          rows={3}
          disabled={isPending}
        />
        <p className="text-xs text-muted-foreground">{m['admin.security.field_trusted_proxy_cidrs_help']()}</p>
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
