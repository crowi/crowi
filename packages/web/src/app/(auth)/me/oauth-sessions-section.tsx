'use client';

import { useState } from 'react';
import { Trash2 } from 'lucide-react';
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
import { summarizeOAuthScopes } from '@/lib/oauth-scope-summary';
import { useDeleteOAuthSession, useOAuthSessions } from '@/lib/use-oauth-sessions';
import * as m from '@paraglide/messages.js';
import { getLocale } from '@paraglide/runtime.js';

const formatDate = (value: string): string =>
  new Date(value).toLocaleString(getLocale() === 'ja' ? 'ja-JP' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' });

export function OAuthSessionsSection() {
  const { data, isLoading, error: fetchError } = useOAuthSessions();
  const deleteSession = useDeleteOAuthSession();

  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Mutation state is never the display source of truth (see
  // `use-oauth-sessions.ts`'s doc comment): every settle — success, 404,
  // or failure — invalidates the list, and `data` above (the refetch) is
  // the only thing this component renders rows from.
  const handleDelete = async (id: string) => {
    setDeleteError(null);
    try {
      await deleteSession.mutateAsync(id);
    } catch {
      setDeleteError(m['me.oauth_sessions.revoke_failed']());
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-8">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
      </div>
    );
  }

  if (fetchError) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{m['me.oauth_sessions.fetch_failed']()}</AlertDescription>
      </Alert>
    );
  }

  const sessions = data?.oauthSessions ?? [];

  return (
    <div className="space-y-4">
      {deleteError && (
        <Alert variant="destructive">
          <AlertDescription>{deleteError}</AlertDescription>
        </Alert>
      )}

      {sessions.length === 0 ? (
        <p className="text-sm text-muted-foreground py-4 text-center">{m['me.oauth_sessions.empty']()}</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {sessions.map((session) => (
            <li key={session.id} className="flex items-start justify-between gap-4 p-4">
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2">
                  <ConnectedAppIcon clientId={session.clientId} host={session.clientHost} className="size-5" />
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2">
                    <span className="font-medium wrap-anywhere">{session.clientName}</span>
                    {session.clientHost !== null && <span className="text-sm text-muted-foreground wrap-anywhere">{session.clientHost}</span>}
                  </div>
                </div>
                {session.clientStatus === 'revoked' && <p className="text-sm text-destructive">{m['me.oauth_sessions.unusable_revoked']()}</p>}
                {session.clientStatus === 'unknown' && <p className="text-sm text-destructive">{m['me.oauth_sessions.unusable_unknown']()}</p>}
                {session.blockedByPolicy && session.clientStatus !== 'revoked' && (
                  <p className="text-sm text-destructive">{m['me.oauth_sessions.blocked_by_policy']()}</p>
                )}
                <p className="text-sm wrap-anywhere">{summarizeOAuthScopes(session.scopes).join(m['admin.ai_integrations.scope_summary_separator']())}</p>
                <p className="text-xs text-muted-foreground">
                  {m['me.oauth_sessions.last_used']({ date: formatDate(session.lastRefreshedAt) })}
                  {' · '}
                  {m['me.oauth_sessions.connected_at']({ date: formatDate(session.authorizedAt) })}
                </p>
              </div>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button type="button" variant="outline" size="icon" title={m['me.oauth_sessions.revoke']()}>
                    <Trash2 className="size-4" />
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{m['me.oauth_sessions.revoke_dialog_title']()}</AlertDialogTitle>
                    <AlertDialogDescription>
                      {/* An MCP-bound connection is checked against its revocation on every request. */}
                      {session.resource !== null
                        ? m['me.oauth_sessions.revoke_dialog_warn_mcp']({ clientName: session.clientName })
                        : m['me.oauth_sessions.revoke_dialog_warn']({ clientName: session.clientName })}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{m['me.oauth_sessions.revoke_dialog_cancel']()}</AlertDialogCancel>
                    <AlertDialogAction onClick={() => handleDelete(session.id)}>{m['me.oauth_sessions.revoke_dialog_confirm']()}</AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
