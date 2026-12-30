'use client';

import type { AdminUserRef, AiIntegrationClient, AiIntegrationRefusalReason } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { getLocale } from '@paraglide/runtime.js';
import { ChevronDown } from 'lucide-react';
import { useId, useState } from 'react';

import { ConnectedAppIcon } from '@/components/connected-app-icon';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { summarizeOAuthScopes } from '@/lib/oauth-scope-summary';
import {
  AiIntegrationRequestError,
  useAdminAiIntegrationClients,
  useAdminAiIntegrationConnections,
  useRevokeAdminAiIntegrationClient,
} from '@/lib/use-admin-ai-integrations';

// Names, hosts, redirect URIs and client ids come from remote documents: render them as text nodes only, never as markup or links.

const REFUSAL_MESSAGES: Record<AiIntegrationRefusalReason, () => string> = {
  'wrong-state': () => m['admin.ai_integrations.refused_wrong_state'](),
  'policy-changed': () => m['admin.ai_integrations.policy_changed'](),
};

const failureMessage = (error: unknown): string =>
  error instanceof AiIntegrationRequestError && error.reason ? REFUSAL_MESSAGES[error.reason]() : m['admin.ai_integrations.action_failed']();

const formatDate = (value: string | null): string =>
  value ? new Date(value).toLocaleString(getLocale() === 'ja' ? 'ja-JP' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '—';

const userLabel = (user: AdminUserRef): string =>
  user.username ? `${user.name ?? user.username} (@${user.username})` : m['admin.ai_integrations.deleted_user']({ id: user.id });

/** At most one mark: a revoked client, one the policy stops, or a row left pending that nobody is connected through. A pending row still in use needs none. */
const statusMark = (client: AiIntegrationClient): string | null => {
  if (client.status === 'revoked') return m['admin.ai_integrations.status_revoked']();
  if (client.blockedByPolicy) return m['admin.ai_integrations.status_blocked']();
  if (client.status === 'pending' && client.connectionCount === 0) return m['admin.ai_integrations.status_not_connected']();
  return null;
};

function Badge({ children }: { children: React.ReactNode }) {
  return <span className="bg-muted shrink-0 rounded px-1.5 py-0.5 text-xs font-medium">{children}</span>;
}

function Item({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 sm:grid sm:grid-cols-[12rem_1fr] sm:gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 wrap-anywhere">{children}</dd>
    </div>
  );
}

export function ClientConnectionsDialog({ clientId, name }: { clientId: string; name: string }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          {m['admin.ai_integrations.show_connections']()}
        </Button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined} className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="break-all">{m['admin.ai_integrations.connections_title']({ name })}</DialogTitle>
        </DialogHeader>
        <ConnectionList clientId={clientId} />
      </DialogContent>
    </Dialog>
  );
}

function ConnectionList({ clientId }: { clientId: string }) {
  const { data, isLoading, error } = useAdminAiIntegrationConnections(clientId);

  if (isLoading) return <LoadingSpinner />;
  if (error || !data) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{m['admin.ai_integrations.connections_failed']()}</AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="min-w-0 space-y-2">
      {data.truncated && <p className="text-muted-foreground text-sm">{m['admin.ai_integrations.connections_truncated']()}</p>}
      <ul className="divide-y border-y">
        {data.connections.map((connection, index) => (
          <li key={`${connection.user.id}-${connection.authorizedAt}-${index}`} className="space-y-0.5 py-3">
            <p className="font-medium wrap-anywhere">{userLabel(connection.user)}</p>
            <p className="text-sm wrap-anywhere">{summarizeOAuthScopes(connection.scopes).join(m['admin.ai_integrations.scope_summary_separator']())}</p>
            <p className="text-muted-foreground text-xs">
              {m['admin.ai_integrations.last_used']({ date: formatDate(connection.lastRefreshedAt ?? connection.authorizedAt) })}
              {' · '}
              {m['admin.ai_integrations.connected_at']({ date: formatDate(connection.authorizedAt) })}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ClientItem({ client }: { client: AiIntegrationClient }) {
  const revoke = useRevokeAdminAiIntegrationClient();
  const [failure, setFailure] = useState<string | null>(null);

  const external = client.source === 'cimd';
  const canRevoke = external && client.status !== 'revoked';
  const title = client.displayName ?? client.clientId;
  const mark = statusMark(client);
  const scopes = summarizeOAuthScopes(client.allowedScopes);

  const runRevoke = async () => {
    setFailure(null);
    try {
      await revoke.mutateAsync(client.clientId);
    } catch (err) {
      setFailure(failureMessage(err));
    }
  };

  return (
    <li>
      <details className="group rounded-md border">
        <summary className="hover:bg-muted/50 focus-visible:ring-ring flex cursor-pointer list-none items-start gap-3 rounded-md p-3 focus-visible:ring-2 focus-visible:outline-none [&::-webkit-details-marker]:hidden">
          <ConnectedAppIcon clientId={client.clientId} host={external ? client.metadataHost : null} className="mt-0.5 size-5" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 font-semibold wrap-anywhere">{title}</span>
              {external && client.metadataHost !== null && <span className="text-muted-foreground min-w-0 text-sm wrap-anywhere">{client.metadataHost}</span>}
              {mark && <Badge>{mark}</Badge>}
            </div>
            <p className="text-muted-foreground text-sm">
              {client.connectedUserCount > 0
                ? m['admin.ai_integrations.users_count']({ count: client.connectedUserCount })
                : m['admin.ai_integrations.users_none']()}
              {client.lastUsedAt !== null && (
                <>
                  {' · '}
                  {m['admin.ai_integrations.last_used']({ date: formatDate(client.lastUsedAt) })}
                </>
              )}
            </p>
          </div>
          <span className="text-muted-foreground flex shrink-0 items-center gap-1 text-sm">
            {m['admin.ai_integrations.details']()}
            <ChevronDown aria-hidden="true" className="size-4 group-open:rotate-180" />
          </span>
        </summary>

        <div className="space-y-3 border-t p-3">
          <dl className="space-y-1 text-sm">
            <Item label={m['admin.ai_integrations.field_client_id']()}>{client.clientId}</Item>
            {client.redirectUris.length > 0 && (
              <Item label={m['admin.ai_integrations.field_redirects']()}>
                <ul>
                  {client.redirectUris.map((uri) => (
                    <li key={uri}>{uri}</li>
                  ))}
                </ul>
              </Item>
            )}
            {scopes.length > 0 && (
              <Item label={m['admin.ai_integrations.field_scopes']()}>{scopes.join(m['admin.ai_integrations.scope_summary_separator']())}</Item>
            )}
            {client.requestedBy && <Item label={m['admin.ai_integrations.field_requested_by']()}>{userLabel(client.requestedBy)}</Item>}
            {client.lastAuthorizedAt && <Item label={m['admin.ai_integrations.field_last_authorized_at']()}>{formatDate(client.lastAuthorizedAt)}</Item>}
            <Item label={m['admin.ai_integrations.field_created_at']()}>{formatDate(client.createdAt)}</Item>
            {(client.revokedBy || client.revokedAt) && (
              <Item label={m['admin.ai_integrations.field_revoked_by']()}>
                {[client.revokedBy ? userLabel(client.revokedBy) : null, client.revokedAt ? formatDate(client.revokedAt) : null]
                  .filter((part) => part !== null)
                  .join(' · ')}
              </Item>
            )}
          </dl>
          {client.lastUsedAt !== null && <p className="text-muted-foreground text-xs">{m['admin.ai_integrations.last_used_help']()}</p>}

          {failure && (
            <Alert variant="destructive">
              <AlertDescription>{failure}</AlertDescription>
            </Alert>
          )}

          {(client.connectionCount > 0 || canRevoke) && (
            <div className="flex flex-wrap gap-2">
              {client.connectionCount > 0 && <ClientConnectionsDialog clientId={client.clientId} name={title} />}
              {canRevoke && (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button type="button" variant="destructive" size="sm" disabled={revoke.isPending}>
                      {m['admin.ai_integrations.revoke']()}
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>{m['admin.ai_integrations.revoke_dialog_title']()}</AlertDialogTitle>
                      <AlertDialogDescription className="wrap-anywhere">
                        {m['admin.ai_integrations.revoke_dialog_warn']({ name: title })}
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>{m['admin.ai_integrations.revoke_dialog_cancel']()}</AlertDialogCancel>
                      <AlertDialogAction onClick={runRevoke}>{m['admin.ai_integrations.revoke_dialog_confirm']()}</AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              )}
            </div>
          )}
        </div>
      </details>
    </li>
  );
}

function ClientSection({ heading, lead, empty, clients }: { heading: string; lead?: string; empty?: string; clients: AiIntegrationClient[] }) {
  const headingId = useId();
  if (clients.length === 0 && !empty) return null;
  return (
    <section aria-labelledby={headingId} className="space-y-2">
      <div>
        <h3 id={headingId} className="font-semibold">
          {heading}
        </h3>
        {lead && <p className="text-muted-foreground text-xs">{lead}</p>}
      </div>
      {clients.length === 0 ? (
        <p className="text-muted-foreground text-sm">{empty}</p>
      ) : (
        <ul className="space-y-2">
          {clients.map((client) => (
            <ClientItem key={client.clientId} client={client} />
          ))}
        </ul>
      )}
    </section>
  );
}

export function AiIntegrationClientInventory() {
  const { data, isLoading, error } = useAdminAiIntegrationClients();
  const external = data?.clients.filter((client) => client.source === 'cimd') ?? [];
  const seeded = data?.clients.filter((client) => client.source === 'seeded') ?? [];

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">{m['admin.ai_integrations.clients_heading']()}</h2>
        <p className="text-muted-foreground text-sm">{m['admin.ai_integrations.clients_lead']()}</p>
      </div>

      {isLoading && <LoadingSpinner />}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{m['admin.ai_integrations.clients_failed']()}</AlertDescription>
        </Alert>
      )}
      {data?.truncated && <p className="text-muted-foreground text-sm">{m['admin.ai_integrations.clients_truncated']()}</p>}
      {data && (
        <>
          <ClientSection
            heading={m['admin.ai_integrations.section_external']()}
            lead={m['admin.ai_integrations.connections_help']()}
            empty={m['admin.ai_integrations.external_empty']()}
            clients={external}
          />
          <ClientSection heading={m['admin.ai_integrations.section_seeded']()} clients={seeded} />
        </>
      )}
    </section>
  );
}
