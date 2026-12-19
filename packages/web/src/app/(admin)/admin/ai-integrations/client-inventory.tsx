'use client';

import type { AdminUserRef, AiIntegrationClient, AiIntegrationRefusalReason } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { getLocale } from '@paraglide/runtime.js';
import { useId, useState } from 'react';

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
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import {
  AiIntegrationRequestError,
  useAddAdminAiIntegrationClient,
  useAdminAiIntegrationClients,
  useAdminAiIntegrationConnections,
  useApproveAdminAiIntegrationClient,
  useRevokeAdminAiIntegrationClient,
} from '@/lib/use-admin-ai-integrations';

// Names, hosts, redirect URIs and client ids come from remote documents: render them as text nodes only, never as markup or links.

const REFUSAL_MESSAGES: Record<AiIntegrationRefusalReason, () => string> = {
  seeded: () => m['admin.ai_integrations.refused_seeded'](),
  revoked: () => m['admin.ai_integrations.refused_revoked'](),
  disabled: () => m['admin.ai_integrations.refused_disabled'](),
  'host-not-allowed': () => m['admin.ai_integrations.refused_host_not_allowed'](),
  'invalid-document': () => m['admin.ai_integrations.refused_invalid_document'](),
  'unusable-record': () => m['admin.ai_integrations.refused_unusable_record'](),
  'metadata-changed': () => m['admin.ai_integrations.refused_metadata_changed'](),
  'wrong-state': () => m['admin.ai_integrations.refused_wrong_state'](),
};

const failureMessage = (error: unknown): string => {
  if (error instanceof AiIntegrationRequestError) {
    if (error.reason) return REFUSAL_MESSAGES[error.reason]();
    if (error.status === 400) return m['admin.ai_integrations.add_invalid_url']();
    if (error.status === 503) return m['admin.ai_integrations.add_unavailable']();
  }
  return m['admin.ai_integrations.action_failed']();
};

const STATUS_LABELS: Record<AiIntegrationClient['status'], () => string> = {
  pending: () => m['admin.ai_integrations.status_pending'](),
  active: () => m['admin.ai_integrations.status_active'](),
  revoked: () => m['admin.ai_integrations.status_revoked'](),
};

const formatDate = (value: string | null): string => (value ? new Date(value).toLocaleString(getLocale() === 'ja' ? 'ja-JP' : 'en-US') : '—');

const userLabel = (user: AdminUserRef): string =>
  user.username ? `${user.name ?? user.username} (@${user.username})` : m['admin.ai_integrations.deleted_user']({ id: user.id });

function Badge({ children }: { children: React.ReactNode }) {
  return <span className="bg-muted shrink-0 rounded px-1.5 py-0.5 text-xs font-medium">{children}</span>;
}

function Item({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 sm:grid sm:grid-cols-[14rem_1fr] sm:gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-all">{children}</dd>
    </div>
  );
}

function UriList({ uris, newUris = [] }: { uris: string[]; newUris?: string[] }) {
  if (uris.length === 0) return '—';
  return (
    <ul>
      {uris.map((uri) => (
        <li key={uri} className="flex flex-wrap items-center gap-2">
          <span className="break-all">{uri}</span>
          {newUris.includes(uri) && <Badge>{m['admin.ai_integrations.new_badge']()}</Badge>}
        </li>
      ))}
    </ul>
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
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle className="break-all">{m['admin.ai_integrations.connections_title']({ name })}</DialogTitle>
          <DialogDescription>{m['admin.ai_integrations.connections_help']()}</DialogDescription>
        </DialogHeader>
        <ConnectionsTable clientId={clientId} />
      </DialogContent>
    </Dialog>
  );
}

function ConnectionsTable({ clientId }: { clientId: string }) {
  const { data, isLoading, error } = useAdminAiIntegrationConnections(clientId);
  const captionId = useId();

  if (isLoading) return <LoadingSpinner />;
  if (error || !data) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{m['admin.ai_integrations.connections_failed']()}</AlertDescription>
      </Alert>
    );
  }

  const headings = [
    m['admin.ai_integrations.column_user'](),
    m['admin.ai_integrations.column_resource'](),
    m['admin.ai_integrations.column_scopes'](),
    m['admin.ai_integrations.column_authorized_at'](),
    m['admin.ai_integrations.column_last_refreshed_at'](),
    m['admin.ai_integrations.column_expires_at'](),
  ];

  return (
    <div className="min-w-0 space-y-2">
      {data.truncated && <p className="text-muted-foreground text-sm">{m['admin.ai_integrations.connections_truncated']()}</p>}
      {/* Focusable so that a keyboard user can scroll the table sideways. */}
      <div role="region" tabIndex={0} aria-labelledby={captionId} className="max-w-full overflow-x-auto">
        <table className="w-full text-left text-sm">
          <caption id={captionId} className="text-muted-foreground pb-2 text-left">
            {m['admin.ai_integrations.connections_caption']()}
          </caption>
          <thead>
            <tr className="border-b">
              {headings.map((heading) => (
                <th key={heading} scope="col" className="p-2 font-medium whitespace-nowrap">
                  {heading}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.connections.map((connection, index) => (
              <tr key={`${connection.user.id}-${connection.authorizedAt}-${index}`} className="border-b align-top">
                <td className="p-2">{userLabel(connection.user)}</td>
                <td className="p-2">{connection.resource ?? '—'}</td>
                <td className="p-2">{connection.scopes.join(' ')}</td>
                <td className="p-2 whitespace-nowrap">{formatDate(connection.authorizedAt)}</td>
                <td className="p-2 whitespace-nowrap">{formatDate(connection.lastRefreshedAt)}</td>
                <td className="p-2 whitespace-nowrap">{formatDate(connection.expiresAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ClientCard({ client }: { client: AiIntegrationClient }) {
  const headingId = useId();
  const approve = useApproveAdminAiIntegrationClient();
  const revoke = useRevokeAdminAiIntegrationClient();
  const [failure, setFailure] = useState<string | null>(null);

  const external = client.source === 'cimd';
  const approvedBefore = external && client.displayName !== null;
  const reapproval = approvedBefore && client.status === 'pending';
  const published = client.publishedRedirectUris ?? [];
  const title = client.displayName ?? client.currentMetadataName ?? client.clientId;
  const busy = approve.isPending || revoke.isPending;

  const run = async (action: () => Promise<unknown>) => {
    setFailure(null);
    try {
      await action();
    } catch (err) {
      setFailure(failureMessage(err));
    }
  };

  const actor = (user: AdminUserRef | null, at?: string | null) => {
    if (!user) return '—';
    return at ? `${userLabel(user)} · ${formatDate(at)}` : userLabel(user);
  };

  return (
    <article aria-labelledby={headingId} className="space-y-3 rounded-md border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={headingId} className="min-w-0 font-semibold break-all">
          {title}
        </h3>
        {external && client.displayName === null && client.currentMetadataName !== null && <Badge>{m['admin.ai_integrations.unapproved_badge']()}</Badge>}
        <Badge>{STATUS_LABELS[client.status]()}</Badge>
      </div>

      {client.status === 'pending' && (
        <p className="text-sm">{reapproval ? m['admin.ai_integrations.redirects_changed']() : m['admin.ai_integrations.pending_help']()}</p>
      )}

      <dl className="space-y-1 text-sm">
        {client.metadataHost !== null && <Item label={m['admin.ai_integrations.field_host']()}>{client.metadataHost}</Item>}
        {client.displayName !== null && client.currentMetadataName !== null && (
          <Item label={m['admin.ai_integrations.field_current_name']()}>{client.currentMetadataName}</Item>
        )}
        <Item label={m['admin.ai_integrations.field_client_id']()}>{client.clientId}</Item>
        <Item label={m['admin.ai_integrations.field_source']()}>
          {external ? m['admin.ai_integrations.source_cimd']() : m['admin.ai_integrations.source_seeded']()}
        </Item>
        <Item label={m['admin.ai_integrations.field_redirects']()}>
          <UriList uris={client.redirectUris} />
        </Item>
        {external && (
          <Item label={m['admin.ai_integrations.field_published_redirects']()}>
            <UriList uris={published} newUris={approvedBefore ? published.filter((uri) => !client.redirectUris.includes(uri)) : []} />
          </Item>
        )}
        <Item label={m['admin.ai_integrations.field_scopes']()}>{client.allowedScopes.join(' ') || '—'}</Item>
        {external && (
          <>
            <Item label={m['admin.ai_integrations.field_requested_by']()}>{actor(client.requestedBy)}</Item>
            <Item label={m['admin.ai_integrations.field_added_by']()}>{actor(client.addedBy)}</Item>
            <Item label={m['admin.ai_integrations.field_approved_by']()}>{actor(client.approvedBy, client.approvedAt)}</Item>
            <Item label={m['admin.ai_integrations.field_revoked_by']()}>{actor(client.revokedBy, client.revokedAt)}</Item>
            <Item label={m['admin.ai_integrations.field_metadata_fetched_at']()}>{formatDate(client.metadataFetchedAt)}</Item>
          </>
        )}
        <Item label={m['admin.ai_integrations.field_created_at']()}>{formatDate(client.createdAt)}</Item>
        <Item label={m['admin.ai_integrations.field_last_authorized_at']()}>{formatDate(client.lastAuthorizedAt)}</Item>
        <Item label={m['admin.ai_integrations.field_last_token_at']()}>{formatDate(client.lastUsedAt)}</Item>
        <Item label={m['admin.ai_integrations.field_connections']()}>
          {m['admin.ai_integrations.connection_counts']({ connections: client.connectionCount, users: client.connectedUserCount })}
        </Item>
      </dl>

      {failure && (
        <Alert variant="destructive">
          <AlertDescription>{failure}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap gap-2">
        {external && client.status === 'pending' && (
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={() =>
              run(() =>
                approve.mutateAsync({
                  clientId: client.clientId,
                  publishedRedirectUris: published,
                  // `currentMetadataName` is null exactly when the published name equals the approved one.
                  metadataName: client.currentMetadataName ?? client.displayName ?? '',
                }),
              )
            }
          >
            {m['admin.ai_integrations.approve']()}
          </Button>
        )}
        {external && client.status !== 'revoked' && (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button type="button" variant="destructive" size="sm" disabled={busy}>
                {m['admin.ai_integrations.revoke']()}
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{m['admin.ai_integrations.revoke_dialog_title']()}</AlertDialogTitle>
                <AlertDialogDescription className="break-all">{m['admin.ai_integrations.revoke_dialog_warn']({ name: title })}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{m['admin.ai_integrations.revoke_dialog_cancel']()}</AlertDialogCancel>
                <AlertDialogAction onClick={() => run(() => revoke.mutateAsync(client.clientId))}>
                  {m['admin.ai_integrations.revoke_dialog_confirm']()}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
        {client.connectionCount > 0 && <ClientConnectionsDialog clientId={client.clientId} name={title} />}
      </div>
    </article>
  );
}

const ADD_OUTCOME_MESSAGES = {
  added: () => m['admin.ai_integrations.add_added'](),
  approved: () => m['admin.ai_integrations.add_approved'](),
  updated: () => m['admin.ai_integrations.add_updated'](),
};

export function AddClientByUrlForm() {
  const add = useAddAdminAiIntegrationClient();
  const [url, setUrl] = useState('');
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const inputId = useId();
  const helpId = useId();

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const clientId = url.trim();
    if (!clientId || add.isPending) return;
    setResult(null);
    try {
      const { outcome } = await add.mutateAsync(clientId);
      setResult({ ok: true, message: ADD_OUTCOME_MESSAGES[outcome]() });
      setUrl('');
    } catch (err) {
      setResult({ ok: false, message: failureMessage(err) });
    }
  };

  return (
    // The server is the only judge of what a valid client URL is.
    <form onSubmit={handleSubmit} noValidate className="space-y-2">
      <Label htmlFor={inputId}>{m['admin.ai_integrations.add_label']()}</Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input id={inputId} type="url" value={url} onChange={(event) => setUrl(event.target.value)} aria-describedby={helpId} />
        <Button type="submit" disabled={add.isPending || url.trim() === ''}>
          {m['admin.ai_integrations.add_submit']()}
        </Button>
      </div>
      <p id={helpId} className="text-muted-foreground text-xs">
        {m['admin.ai_integrations.add_help']()}
      </p>
      {result && (
        <Alert variant={result.ok ? 'success' : 'destructive'} role={result.ok ? 'status' : 'alert'}>
          <AlertDescription>{result.message}</AlertDescription>
        </Alert>
      )}
    </form>
  );
}

export function AiIntegrationClientInventory() {
  const { data, isLoading, error } = useAdminAiIntegrationClients();

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">{m['admin.ai_integrations.clients_heading']()}</h2>
        <p className="text-muted-foreground text-sm">{m['admin.ai_integrations.clients_lead']()}</p>
        <p className="text-muted-foreground text-xs">{m['admin.ai_integrations.connections_help']()}</p>
      </div>

      <AddClientByUrlForm />

      {isLoading && <LoadingSpinner />}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{m['admin.ai_integrations.clients_failed']()}</AlertDescription>
        </Alert>
      )}
      {data?.truncated && <p className="text-muted-foreground text-sm">{m['admin.ai_integrations.clients_truncated']()}</p>}
      {data?.clients.map((client) => (
        <ClientCard key={client.clientId} client={client} />
      ))}
    </section>
  );
}
