'use client';

import type { AiIntegrationPolicy, AiIntegrationSettingsResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Check, Plus, Save } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { ConnectedAppIcon } from '@/components/connected-app-icon';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { AI_SERVICE_HOSTS } from '@/lib/ai-service-hosts';
import { AiIntegrationRequestError, useReloadAdminAiIntegrationSettings, useUpdateAdminAiIntegrationPolicy } from '@/lib/use-admin-ai-integrations';

type ScopeCap = AiIntegrationPolicy['scopeCap'];
type Field = keyof AiIntegrationPolicy;

const FIELDS: readonly Field[] = ['enabled', 'allowedHosts', 'scopeCap'];

const FIELD_ERROR_MESSAGES: Record<Field, () => string> = {
  enabled: () => m['admin.ai_integrations.error_enabled'](),
  allowedHosts: () => m['admin.ai_integrations.error_allowed_hosts'](),
  scopeCap: () => m['admin.ai_integrations.error_scope_cap'](),
};

const parseHosts = (raw: string): string[] =>
  raw
    .split(/\r\n|\r|\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

export function AiIntegrationPolicyForm({ policy, revision: initialRevision }: { policy: AiIntegrationPolicy; revision: string }) {
  // The revision the fields below were filled from. Not the prop at save time: that follows a refetch the fields do not.
  const [revision, setRevision] = useState(initialRevision);
  const [enabled, setEnabled] = useState(policy.enabled);
  const [hostsText, setHostsText] = useState(policy.allowedHosts.join('\n'));
  const [scopeCap, setScopeCap] = useState<ScopeCap>(policy.scopeCap);
  const [invalidField, setInvalidField] = useState<Field | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const update = useUpdateAdminAiIntegrationPolicy();
  const reload = useReloadAdminAiIntegrationSettings();
  const isPending = update.isPending;

  const refs = {
    enabled: useRef<HTMLButtonElement>(null),
    allowedHosts: useRef<HTMLTextAreaElement>(null),
    scopeCap: useRef<HTMLButtonElement>(null),
  };
  const invalidRef = invalidField ? refs[invalidField] : null;

  useEffect(() => {
    if (!isPending) invalidRef?.current?.focus();
  }, [invalidRef, isPending]);

  const clearFeedback = () => {
    setInvalidField(null);
    setFailure(null);
    setSaved(false);
  };

  const listedHosts = parseHosts(hostsText).map((host) => host.toLowerCase());
  const addHost = (host: string) => {
    const current = hostsText.trimEnd();
    setHostsText(current === '' ? host : `${current}\n${host}`);
    clearFeedback();
  };

  const show = (settings: AiIntegrationSettingsResponse) => {
    setEnabled(settings.policy.enabled);
    setHostsText(settings.policy.allowedHosts.join('\n'));
    setScopeCap(settings.policy.scopeCap);
    setRevision(settings.revision);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isPending) return;
    clearFeedback();
    try {
      // The server normalizes hosts; show what was stored.
      show(await update.mutateAsync({ enabled, allowedHosts: parseHosts(hostsText), scopeCap, revision }));
      setSaved(true);
    } catch (err) {
      if (err instanceof AiIntegrationRequestError && err.reason === 'policy-changed') {
        const latest = await reload().catch(() => null);
        if (latest) show(latest);
        setFailure(latest ? m['admin.ai_integrations.policy_changed']() : m['admin.ai_integrations.save_failed']());
        return;
      }
      const field = err instanceof AiIntegrationRequestError ? (FIELDS.find((name) => err.fieldErrors[name]) ?? null) : null;
      setInvalidField(field);
      setFailure(field ? m['admin.common.field_errors_summary']() : m['admin.ai_integrations.save_failed']());
    }
  };

  /** Error state of one field; the message is referenced only while it is shown. */
  const errorProps = (field: Field, helpId?: string) => ({
    'aria-invalid': invalidField === field ? true : undefined,
    'aria-describedby': [helpId, invalidField === field && `ai-integrations-${field}-error`].filter(Boolean).join(' ') || undefined,
  });
  const errorMessage = (field: Field) =>
    invalidField === field && (
      <p id={`ai-integrations-${field}-error`} className="text-destructive text-sm">
        {FIELD_ERROR_MESSAGES[field]()}
      </p>
    );

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold">{m['admin.ai_integrations.policy_heading']()}</h2>
        <p className="text-muted-foreground text-sm">{m['admin.ai_integrations.policy_lead']()}</p>
      </div>

      {failure && (
        <Alert variant="destructive">
          <AlertDescription>{failure}</AlertDescription>
        </Alert>
      )}
      {saved && (
        <Alert variant="success" role="status">
          <AlertDescription>{m['admin.ai_integrations.saved']()}</AlertDescription>
        </Alert>
      )}

      <div className="space-y-2">
        <div className="flex items-center gap-3">
          <Switch
            ref={refs.enabled}
            id="ai-integrations-enabled"
            checked={enabled}
            disabled={isPending}
            onCheckedChange={(checked) => {
              setEnabled(checked);
              clearFeedback();
            }}
            {...errorProps('enabled')}
          />
          <Label htmlFor="ai-integrations-enabled">{m['admin.ai_integrations.enabled_label']()}</Label>
        </div>
        {errorMessage('enabled')}
      </div>

      <div className="space-y-2">
        <Label htmlFor="ai-integrations-hosts">{m['admin.ai_integrations.hosts_label']()}</Label>
        <div className="flex flex-wrap gap-2">
          {AI_SERVICE_HOSTS.map(({ service, host }) => {
            const added = listedHosts.includes(host);
            // `aria-disabled` rather than `disabled`, so the button keeps focus after it is used.
            return (
              <Button
                key={host}
                type="button"
                variant="outline"
                size="sm"
                disabled={isPending}
                aria-disabled={added}
                className="aria-disabled:cursor-default aria-disabled:opacity-60"
                onClick={() => {
                  if (!added) addHost(host);
                }}
              >
                <ConnectedAppIcon host={host} />
                {added ? m['admin.ai_integrations.host_preset_added']({ service }) : m['admin.ai_integrations.host_preset_add']({ service })}
                {added ? <Check aria-hidden /> : <Plus aria-hidden />}
              </Button>
            );
          })}
        </div>
        <Textarea
          ref={refs.allowedHosts}
          id="ai-integrations-hosts"
          value={hostsText}
          onChange={(event) => {
            setHostsText(event.target.value);
            clearFeedback();
          }}
          rows={5}
          disabled={isPending}
          spellCheck={false}
          autoCapitalize="none"
          {...errorProps('allowedHosts', 'ai-integrations-hosts-help')}
        />
        {errorMessage('allowedHosts')}
        <p id="ai-integrations-hosts-help" className="text-muted-foreground text-xs">
          {m['admin.ai_integrations.hosts_help']()}
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor="ai-integrations-scope-cap">{m['admin.ai_integrations.scope_cap_label']()}</Label>
        <Select
          value={scopeCap}
          disabled={isPending}
          onValueChange={(value) => {
            setScopeCap(value as ScopeCap);
            clearFeedback();
          }}
        >
          <SelectTrigger ref={refs.scopeCap} id="ai-integrations-scope-cap" className="w-full" {...errorProps('scopeCap', 'ai-integrations-scope-cap-help')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="read">{m['admin.ai_integrations.scope_cap_read']()}</SelectItem>
            <SelectItem value="read_write">{m['admin.ai_integrations.scope_cap_read_write']()}</SelectItem>
          </SelectContent>
        </Select>
        {errorMessage('scopeCap')}
        <p id="ai-integrations-scope-cap-help" className="text-muted-foreground text-xs">
          {m['admin.ai_integrations.scope_cap_help']()}
        </p>
      </div>

      <div className="flex justify-end">
        <Button type="submit" size="lg" disabled={isPending}>
          <Save className="mr-2" />
          {isPending ? m['admin.common.submit_pending']() : m['admin.common.submit']()}
        </Button>
      </div>
    </form>
  );
}
