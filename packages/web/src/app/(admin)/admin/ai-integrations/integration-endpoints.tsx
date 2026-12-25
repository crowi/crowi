'use client';

import type { AiIntegrationEndpointsInfo } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Check, Copy } from 'lucide-react';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { copyFailureMessage, useCopyFeedback } from '@/lib/use-copy-feedback';

export function AiIntegrationEndpoints({ endpoints }: { endpoints: AiIntegrationEndpointsInfo | null }) {
  const { copied, failed, copy } = useCopyFeedback();

  return (
    <section className="space-y-4">
      <h2 className="text-lg font-semibold">{m['admin.ai_integrations.endpoints_heading']()}</h2>

      {endpoints ? (
        <dl className="space-y-3 text-sm">
          <div>
            <dt className="font-medium">{m['admin.ai_integrations.mcp_url_label']()}</dt>
            <dd className="flex flex-wrap items-center gap-2">
              <code className="break-all">{endpoints.mcpUrl}</code>
              <Button type="button" variant="outline" size="sm" onClick={() => copy(endpoints.mcpUrl)}>
                {copied ? <Check className="mr-1 size-4" /> : <Copy className="mr-1 size-4" />}
                {m['admin.ai_integrations.copy_mcp_url']()}
              </Button>
              <span role="status" className="text-muted-foreground text-xs">
                {copied ? m['admin.ai_integrations.copied']() : copyFailureMessage(failed)}
              </span>
            </dd>
            <dd className="text-muted-foreground text-xs">{m['admin.ai_integrations.mcp_url_help']()}</dd>
          </div>
          <div>
            <dt className="font-medium">{m['admin.ai_integrations.issuer_label']()}</dt>
            <dd>
              <code className="break-all">{endpoints.issuer}</code>
            </dd>
          </div>
          <div>
            <dt className="font-medium">{m['admin.ai_integrations.metadata_url_label']()}</dt>
            <dd>
              <code className="break-all">{endpoints.protectedResourceMetadataUrl}</code>
            </dd>
          </div>
        </dl>
      ) : (
        <Alert variant="destructive">
          <AlertDescription>{m['admin.ai_integrations.endpoints_unavailable']()}</AlertDescription>
        </Alert>
      )}

      <ul className="text-muted-foreground list-disc space-y-1 pl-4 text-xs">
        <li>{m['admin.ai_integrations.note_switch_off']()}</li>
        <li>{m['admin.ai_integrations.note_well_known']()}</li>
      </ul>
    </section>
  );
}
