import { useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import type { PendingLinkCompletion } from './linked-accounts-section';

/**
 * Takes the completion code of an account link off the URL, once, and holds it until it is confirmed or dismissed.
 * `tab` names the settings tab to leave in the URL.
 */
export function useCapturedLinkCompletion(tab?: string) {
  const searchParams = useSearchParams();
  const [pending, setPending] = useState<PendingLinkCompletion | null>(null);
  const captured = useRef(false);

  useEffect(() => {
    if (captured.current) return;
    const provider = searchParams.get('provider');
    const code = searchParams.get('link_completion');
    // One without the other is not a completion redirect.
    if (!provider || !code) return;
    captured.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- A one-time arrival value, taken off the URL right below.
    setPending({ provider, code });
    const url = new URL(window.location.href);
    url.searchParams.delete('link_completion');
    if (tab) url.searchParams.set('tab', tab);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }, [searchParams, tab]);

  return [pending, setPending] as const;
}
