'use client';

import { useId, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { type AuthorizeContextResponse, CROWI_MCP_CLIENT_ID, EXTERNAL_SCOPE_CHOICES } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { ConnectedAppIcon } from '@/components/connected-app-icon';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

type ScopeChoice = NonNullable<AuthorizeContextResponse['scopeChoice']>;
type Choice = ScopeChoice['preselect'];

const CHOICE_SCOPE: Record<Choice, string> = { read: EXTERNAL_SCOPE_CHOICES.read.join(' '), read_write: EXTERNAL_SCOPE_CHOICES.read_write.join(' ') };

export interface ExternalConsentCardProps {
  clientName: string;
  /** null for a local app (`crowi-mcp`): it has no host of its own to show. */
  metadataHost: string | null;
  redirectTarget: string;
  resource: string | null;
  account: AuthorizeContextResponse['account'];
  scopeChoice: ScopeChoice;
  /** The scopes the app can be granted: the disclosure names only what is in them. */
  scopes: readonly string[];
  error: string | null;
  isSubmitting: boolean;
  disabled: boolean;
  onApprove: (scope: string) => void;
  onDeny: () => void;
}

/**
 * Consent for a client whose tokens only work for MCP: an external (client ID
 * metadata document) client, or a local app (`metadataHost` null). Everything
 * shown was verified by the server and is rendered as text only.
 */
export function ExternalConsentCard({
  clientName,
  metadataHost,
  redirectTarget,
  resource,
  account,
  scopeChoice,
  scopes,
  error,
  isSubmitting,
  disabled,
  onApprove,
  onDeny,
}: ExternalConsentCardProps) {
  const [choice, setChoice] = useState<Choice>(scopeChoice.preselect);
  const id = useId();
  const choiceLabel = (value: Choice) => (value === 'read' ? m['oauth.consent.external_choice_read']() : m['oauth.consent.external_choice_read_write']());
  const choiceHint = (value: Choice) => {
    if (value === 'read')
      return scopes.includes('feeds:read') ? m['oauth.consent.external_choice_read_hint_with_feeds']() : m['oauth.consent.external_choice_read_hint']();
    if (!scopes.includes('feeds:write')) return m['oauth.consent.external_choice_read_write_hint']();
    return scopes.includes('pages:write')
      ? m['oauth.consent.external_choice_read_write_hint_with_feeds']()
      : m['oauth.consent.external_choice_read_write_hint_feeds_only']();
  };
  // A single `read_write` choice means the app holds no read permission at all.
  const fixedLabel = choice === 'read' ? choiceLabel(choice) : m['oauth.consent.external_choice_write_only']();

  const writeDisclosure = !scopes.includes('feeds:write')
    ? m['oauth.consent.external_disclosure_write']
    : scopes.includes('pages:write')
      ? m['oauth.consent.external_disclosure_write_with_feeds']
      : m['oauth.consent.external_disclosure_write_feeds_only'];

  const details = [
    { term: m['oauth.consent.external_redirect_label'](), value: redirectTarget },
    ...(resource === null ? [] : [{ term: m['oauth.consent.external_resource_label'](), value: resource }]),
    { term: m['oauth.consent.external_account_label'](), value: `${account.name} (@${account.username})` },
  ];

  return (
    <Card className="w-full max-w-md">
      <CardHeader>
        <span className="w-fit rounded-full border px-2 py-0.5 text-xs font-medium">
          {metadataHost === null ? m['oauth.consent.local_badge']() : m['oauth.consent.external_badge']()}
        </span>
        <div className="flex items-center gap-2">
          <ConnectedAppIcon clientId={CROWI_MCP_CLIENT_ID} host={metadataHost} className="size-6" />
          <CardTitle className="break-words [overflow-wrap:anywhere]">{m['oauth.consent.external_title']({ name: clientName })}</CardTitle>
        </div>
        {metadataHost !== null && <CardDescription className="break-all">{metadataHost}</CardDescription>}
      </CardHeader>
      <CardContent className="space-y-4">
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <dl className="divide-y rounded-md border text-sm">
          {details.map(({ term, value }) => (
            <div key={term} className="px-3 py-2">
              <dt className="text-muted-foreground">{term}</dt>
              <dd className="break-all">{value}</dd>
            </div>
          ))}
        </dl>

        {scopeChoice.options.length > 1 ? (
          <fieldset className="space-y-2" disabled={disabled || isSubmitting}>
            <legend className="mb-2 text-sm font-medium">{m['oauth.consent.external_permission_legend']()}</legend>
            {scopeChoice.options.map((value) => (
              <div key={value} className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  id={`${id}-${value}`}
                  name={`${id}-permission`}
                  value={value}
                  className="accent-primary mt-0.5 size-4 shrink-0"
                  aria-describedby={`${id}-${value}-hint`}
                  checked={choice === value}
                  onChange={() => setChoice(value)}
                />
                <div>
                  <label htmlFor={`${id}-${value}`}>{choiceLabel(value)}</label>
                  <p id={`${id}-${value}-hint`} className="text-muted-foreground">
                    {choiceHint(value)}
                  </p>
                </div>
              </div>
            ))}
          </fieldset>
        ) : (
          <div className="space-y-1 text-sm">
            <p className="font-medium">{m['oauth.consent.external_permission_legend']()}</p>
            <p>{fixedLabel}</p>
            <p className="text-muted-foreground">{choiceHint(choice)}</p>
          </div>
        )}

        <div className="space-y-2 text-sm text-muted-foreground">
          <p>
            {metadataHost === null
              ? m['oauth.consent.local_disclosure_content']()
              : m['oauth.consent.external_disclosure_content']({ name: clientName, host: metadataHost })}
          </p>
          <p>{writeDisclosure({ name: clientName })}</p>
        </div>

        <Alert variant="destructive">
          <TriangleAlert />
          <AlertDescription className="font-medium">{m['oauth.consent.external_warning']()}</AlertDescription>
        </Alert>

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="outline" onClick={onDeny} disabled={disabled || isSubmitting}>
            {m['oauth.consent.deny']()}
          </Button>
          <Button type="button" onClick={() => onApprove(CHOICE_SCOPE[choice])} disabled={disabled || isSubmitting}>
            {m['oauth.consent.approve']()}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
