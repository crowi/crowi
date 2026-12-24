'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { type AuthorizeContextRequest, isExplicitPermissionScope } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ErrorAlert } from '@/components/ui/error-alert';
import { apiClient } from '@/lib/api-client';
import { OAUTH_AUTHORIZE_INIT, useOAuthAuthorizeContext } from '@/lib/use-oauth-authorize-context';
import { ConsentCard } from './consent-card';
import { ExternalConsentCard } from './external-consent-card';

/**
 * RFC-0010 Phase 3 — OAuth consent screen (RFC-0022 §10.4).
 *
 * Sends the authorization request in the query string to the server once
 * (`POST /oauth/authorize/context`) and renders only what the server answers.
 * Approving and cancelling name that stored context, never the query values, and
 * the page only ever navigates to a server-built URL.
 *
 *  - **trusted first-party client** (`crowi-ios`, RFC-0016 §4.4): never renders a
 *    consent card, including on failure; it approves automatically, and a
 *    failure offers a retry that creates a new context first.
 *  - **client whose tokens only work for MCP** (an external client, or
 *    `crowi-mcp` for local tools such as Claude Code and Codex): the server
 *    offers a scope choice, so `ExternalConsentCard`, always a human decision.
 *  - **everything else** (`crowi-cli`): `ConsentCard`.
 *
 * Lives under `(auth)`, so an unauthenticated user is redirected to login
 * first and returns here via `continue`.
 */
function useAuthorizationRequest(): AuthorizeContextRequest | null {
  const params = useSearchParams();
  const clientId = params.get('client_id') ?? '';
  const redirectUri = params.get('redirect_uri') ?? '';
  const scope = params.get('scope');
  const codeChallenge = params.get('code_challenge') ?? '';
  const codeChallengeMethod = params.get('code_challenge_method') ?? 'S256';
  const state = params.get('state');
  // RFC 8707 `resource` is passed through verbatim; the server validates it. More than one value is never a valid request.
  const resources = params.getAll('resource');

  // Only the shape is checked here; whether the values are acceptable is the server's answer.
  if (clientId === '' || redirectUri === '' || codeChallenge === '' || codeChallengeMethod !== 'S256' || resources.length > 1) return null;
  return {
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    ...(scope !== null ? { scope } : {}),
    ...(state !== null ? { state } : {}),
    ...(resources.length === 1 ? { resource: resources[0] } : {}),
  };
}

/** A refused approval or denial: whether the context is gone, and what to say. */
async function describeFailure(response: { status: number; json: () => Promise<unknown> }): Promise<{ expired: boolean; message: string }> {
  if (response.status !== 400) return { expired: false, message: m['oauth.consent.error_failed']() };
  const body = (await response.json()) as { error?: string };
  return body.error === 'invalid_request'
    ? { expired: true, message: m['oauth.consent.context_expired']() }
    : { expired: false, message: m['oauth.consent.error_invalid_request']() };
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex justify-center py-8">{children}</div>;
}

function ErrorScreen({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <Centered>
      <div className="w-full max-w-md">
        <ErrorAlert message={message} onRetry={onRetry} />
      </div>
    </Centered>
  );
}

/** A terminal answer. No buttons: the server verified no callback to return to. */
function NoticeScreen({ title, description }: { title: string; description: string }) {
  return (
    <Centered>
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
      </Card>
    </Centered>
  );
}

function ConsentScreen() {
  const request = useAuthorizationRequest();
  const query = useOAuthAuthorizeContext(request);
  const context = query.data?.kind === 'ok' ? query.data.context : null;
  // Explicit permission scopes always need a human click, even for trusted clients.
  const isTrusted = context !== null && !context.client.external && context.client.trusted && !context.scopes.some(isExplicitPermissionScope);

  const [isApproving, setIsApproving] = useState(false);
  const [isDenying, setIsDenying] = useState(false);
  const [isExpired, setIsExpired] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (send: () => Promise<Response>) => {
    setError(null);
    try {
      const response = await send();
      if (response.status === 200) {
        const body = (await response.json()) as { redirectUri: string };
        window.location.href = body.redirectUri;
        return;
      }
      const failure = await describeFailure(response);
      setIsExpired(failure.expired);
      setError(failure.message);
    } catch {
      setError(m['oauth.consent.error_failed']());
    }
  };

  const approve = async (handle: string, scope?: string) => {
    setIsApproving(true);
    await submit(() => apiClient.oauth.authorize.$post({ json: { context: handle, ...(scope ? { scope } : {}) } }, OAUTH_AUTHORIZE_INIT));
    setIsApproving(false);
  };

  const deny = async (handle: string) => {
    setIsDenying(true);
    await submit(() => apiClient.oauth.authorize.deny.$post({ json: { context: handle } }, OAUTH_AUTHORIZE_INIT));
    setIsDenying(false);
  };

  // A spent context cannot be sent again, so a retry creates a new one first.
  const retryAutoApprove = async () => {
    setError(null);
    setIsExpired(false);
    const { data } = await query.refetch();
    if (data?.kind === 'ok') await approve(data.context.context);
  };

  // Trusted first-party clients approve as soon as the context confirms it.
  // The once-only guard lives in a ref, not `useState`: React StrictMode (dev)
  // double-invokes a mount effect before the first invocation's state update has
  // flushed, which would submit twice.
  const autoApproveFiredRef = useRef(false);
  const autoApproveContext = isTrusted ? context.context : null;
  useEffect(() => {
    if (autoApproveContext === null || autoApproveFiredRef.current) return;
    autoApproveFiredRef.current = true;
    void approve(autoApproveContext);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoApproveContext]);

  if (request === null) return <ErrorScreen message={m['oauth.consent.error_invalid_request']()} />;

  const interim = (
    <Centered>
      <p className="py-8 text-center text-muted-foreground">{m['oauth.consent.auto_approving']()}</p>
    </Centered>
  );
  const outcome = query.data;
  if (outcome === undefined) return interim;

  switch (outcome.kind) {
    case 'pending':
      return <NoticeScreen title={m['oauth.consent.pending_title']()} description={m['oauth.consent.pending_description']()} />;
    case 'unusable':
      return <NoticeScreen title={m['oauth.consent.unusable_title']()} description={m['oauth.consent.unusable_description']()} />;
    case 'unavailable':
      return <NoticeScreen title={m['oauth.consent.unavailable_title']()} description={m['oauth.consent.unavailable_description']()} />;
    case 'invalid':
      return <ErrorScreen message={m['oauth.consent.error_invalid_request']()} />;
    case 'failed':
      return <ErrorScreen message={m['oauth.consent.error_failed']()} />;
  }

  const { client, scopes, scopeChoice } = outcome.context;
  const handle = outcome.context.context;

  // A trusted client never renders a consent card, even when the approval failed.
  if (isTrusted) {
    return error === null ? interim : <ErrorScreen message={error} onRetry={() => void retryAutoApprove()} />;
  }

  return (
    <Centered>
      {scopeChoice !== null ? (
        <ExternalConsentCard
          clientName={client.name}
          metadataHost={client.metadataHost}
          redirectTarget={outcome.context.redirectTarget}
          resource={outcome.context.resource}
          account={outcome.context.account}
          scopeChoice={scopeChoice}
          error={error}
          isSubmitting={isApproving || isDenying}
          disabled={isExpired}
          onApprove={(scope) => void approve(handle, scope)}
          onDeny={() => void deny(handle)}
        />
      ) : (
        <ConsentCard
          clientName={client.name}
          scopes={scopes}
          error={error}
          isApproving={isApproving}
          disabled={isExpired || isDenying}
          onApprove={() => void approve(handle)}
          onDeny={() => void deny(handle)}
        />
      )}
    </Centered>
  );
}

export default function OAuthAuthorizePage() {
  return (
    <Suspense fallback={<div className="py-8 text-center text-muted-foreground">…</div>}>
      <ConsentScreen />
    </Suspense>
  );
}
