'use client';

import * as m from '@paraglide/messages.js';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent } from '@/components/ui/card';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { useAdminAiIntegrationSettings } from '@/lib/use-admin-ai-integrations';

import { AiIntegrationClientInventory } from './client-inventory';
import { AiIntegrationEndpoints } from './integration-endpoints';
import { AiIntegrationPolicyForm } from './policy-form';

/** /admin/ai-integrations — external MCP clients over OAuth. The (admin) layout enforces the admin requirement. */
export default function AdminAiIntegrationsPage() {
  const { data, isLoading, error } = useAdminAiIntegrationSettings();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{m['admin.nav_ai_integrations']()}</h1>
        <p className="text-muted-foreground mt-1 text-sm">{m['admin.nav_ai_integrations_summary']()}</p>
      </div>

      {isLoading && <LoadingSpinner />}

      {!isLoading && error && (
        <Alert variant="destructive">
          <AlertDescription>{m['admin.ai_integrations.load_failed']()}</AlertDescription>
        </Alert>
      )}

      {data && (
        <>
          <Card>
            <CardContent className="pt-6">
              <AiIntegrationPolicyForm policy={data.policy} revision={data.revision} />
            </CardContent>
          </Card>
          <Card>
            <CardContent className="pt-6">
              <AiIntegrationEndpoints endpoints={data.endpoints} />
            </CardContent>
          </Card>
        </>
      )}

      <Card>
        <CardContent className="pt-6">
          <AiIntegrationClientInventory />
        </CardContent>
      </Card>
    </div>
  );
}
