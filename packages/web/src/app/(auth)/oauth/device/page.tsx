'use client';

import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { CheckCircle2, TriangleAlert, XCircle } from 'lucide-react';
import * as m from '@paraglide/messages.js';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { apiClient } from '@/lib/api-client';
import { clientDisplayName } from '@/lib/oauth-clients';
import { useAuth } from '@/lib/use-auth';
import { ConsentCard } from '../authorize/consent-card';
import { DeviceForm } from './device-form';

type Step = { kind: 'enter' } | { kind: 'consent'; userCode: string; clientId: string; scopes: string[] } | { kind: 'done'; result: 'approved' | 'denied' };

/**
 * The code as the application shows it (`ABCD-1234`). The value can come from the URL, so anything the server ignores
 * when it looks the code up is dropped rather than displayed.
 */
function canonicalUserCode(input: string): string {
  const cleaned = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return cleaned.length === 8 ? `${cleaned.slice(0, 4)}-${cleaned.slice(4)}` : cleaned;
}

/**
 * RFC-0010 Phase 4 — OAuth Device Authorization Grant consent screen
 * (RFC 8628). The user reaches this either by typing the `user_code` shown
 * by a headless CLI or by following `verification_uri_complete`
 * (`?user_code=`). Flow:
 *
 *   1. Enter / confirm the user_code → look it up via `GET /oauth/device`
 *      (returns the requesting client + requested scopes).
 *   2. Show the same consent card as the authorize-code flow (PHASE4-Q8) —
 *      all-or-nothing approval (PHASE4-Q3) — plus the code, the signed-in
 *      account and a warning, since the request may come from someone else.
 *   3. Approve / deny → `POST /oauth/device/verify` → completion screen
 *      telling the user to return to the CLI.
 *
 * Lives under `(auth)`, so an unauthenticated user is redirected to login
 * first and returns here via `continue`.
 */
function DeviceScreen() {
  const params = useSearchParams();
  const { user } = useAuth();
  const initialUserCode = params.get('user_code') ?? '';

  const [step, setStep] = useState<Step>({ kind: 'enter' });
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const lookup = async (userCode: string) => {
    const code = canonicalUserCode(userCode);
    setIsBusy(true);
    setError(null);
    try {
      const response = await apiClient.oauth.device.$get({ query: { user_code: code } });
      if (response.status === 200) {
        const body = await response.json();
        setStep({ kind: 'consent', userCode: code, clientId: body.client_id, scopes: body.scopes });
        return;
      }
      setError(m['oauth.device.error_not_found']());
    } catch {
      setError(m['oauth.device.error_failed']());
    } finally {
      setIsBusy(false);
    }
  };

  const verify = async (userCode: string, action: 'approve' | 'deny') => {
    setIsBusy(true);
    setError(null);
    try {
      const response = await apiClient.oauth.device.verify.$post({ json: { user_code: userCode, action } });
      if (response.status === 200) {
        const body = await response.json();
        setStep({ kind: 'done', result: body.status });
        return;
      }
      setError(m['oauth.device.error_failed']());
    } catch {
      setError(m['oauth.device.error_failed']());
    } finally {
      setIsBusy(false);
    }
  };

  if (step.kind === 'done') {
    const approved = step.result === 'approved';
    return (
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="flex items-center gap-2">
            {approved ? <CheckCircle2 className="size-5 text-[var(--crowi-primary)]" /> : <XCircle className="size-5 text-muted-foreground" />}
            <CardTitle>{approved ? m['oauth.device.done_approved_title']() : m['oauth.device.done_denied_title']()}</CardTitle>
          </div>
          <CardDescription>{approved ? m['oauth.device.done_approved_lead']() : m['oauth.device.done_denied_lead']()}</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">{m['oauth.device.return_to_cli']()}</p>
        </CardContent>
      </Card>
    );
  }

  if (step.kind === 'consent') {
    return (
      <ConsentCard
        clientName={clientDisplayName(step.clientId)}
        scopes={step.scopes}
        error={error}
        isApproving={isBusy}
        onApprove={() => verify(step.userCode, 'approve')}
        onDeny={() => verify(step.userCode, 'deny')}
      >
        <dl className="divide-y rounded-md border text-sm">
          <div className="px-3 py-2">
            <dt className="text-muted-foreground">{m['oauth.device.code_label']()}</dt>
            <dd className="font-mono tracking-widest">{step.userCode}</dd>
          </div>
          {user && (
            <div className="px-3 py-2">
              <dt className="text-muted-foreground">{m['oauth.device.account_label']()}</dt>
              <dd className="break-all">{`${user.name} (@${user.username})`}</dd>
            </div>
          )}
        </dl>
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertDescription className="font-medium">{m['oauth.device.warning']()}</AlertDescription>
        </Alert>
      </ConsentCard>
    );
  }

  return <DeviceForm initialUserCode={initialUserCode} error={error} isSubmitting={isBusy} onSubmit={lookup} />;
}

export default function OAuthDevicePage() {
  return (
    <div className="flex justify-center py-8">
      <Suspense fallback={<div className="py-8 text-center text-muted-foreground">…</div>}>
        <DeviceScreen />
      </Suspense>
    </div>
  );
}
