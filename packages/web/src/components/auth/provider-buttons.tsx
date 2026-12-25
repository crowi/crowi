'use client';

import * as m from '@paraglide/messages.js';
import { useState } from 'react';
import { BRAND_MARK_BY_PROVIDER } from '@/components/brand-icons';
import { Button } from '@/components/ui/button';
import { buildProviderStartUrl } from '@/lib/auth-handoff';
import { safeContinueUrl } from '@/lib/login-redirect';
import type { AuthProviderSummary } from '@/lib/use-auth-providers';

/**
 * The provider's own logo when we ship one, otherwise nothing.
 *
 * `iconUrl` from the API is deliberately NOT used as a fallback: it
 * would make the sign-in screen depend on a third-party host being
 * reachable, and disclose every visitor to that host before anyone has
 * chosen to sign in with it. A label-only button beats both.
 */
function ProviderMark({ provider }: { provider: AuthProviderSummary }) {
  const Mark = BRAND_MARK_BY_PROVIDER[provider.name];
  return Mark ? <Mark className="h-4 w-4" /> : null;
}

export interface ProviderButtonsProps {
  providers: AuthProviderSummary[];
  /** Where to land afterwards, as received (`?continue=`); sanitised here. */
  continueUrl: string | null;
  onStart?: () => void;
  onError: (message: string) => void;
}

/** One sign-in button per provider. An unknown visitor who uses one is taken on to registration. */
export function ProviderButtons({ providers, continueUrl, onStart, onError }: ProviderButtonsProps) {
  const [starting, setStarting] = useState<string | null>(null);

  // Not a plain `<a href>`: the phase-1 `/start` contract requires a
  // sender proof (`handoff_jwk` + `handoff_proof`) that has to be
  // generated and signed in this browser first, so the URL only exists
  // after an async step. Once built we hand over with a full-page
  // navigation — the flow leaves the SPA for the identity provider.
  const start = async (provider: string) => {
    onStart?.();
    setStarting(provider);
    try {
      window.location.assign(await buildProviderStartUrl(provider, safeContinueUrl(continueUrl)));
    } catch {
      onError(m['auth.providers.load_failed']());
      setStarting(null);
    }
  };

  return providers.map((provider) => (
    <Button
      key={provider.name}
      type="button"
      variant="outline"
      className="h-auto min-h-10 w-full whitespace-normal py-2 wrap-anywhere"
      size="lg"
      disabled={starting !== null}
      onClick={() => void start(provider.name)}
    >
      <ProviderMark provider={provider} />
      {m['auth.providers.sign_in_with']({ provider: provider.buttonLabel })}
    </Button>
  ));
}
