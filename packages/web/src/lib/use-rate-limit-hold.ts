'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_RETRY_AFTER_SECONDS, type PasskeyFailure } from './passkey-browser';

/** `rateLimited` stays true for as long as the server asked after a rate-limited failure. */
export function useRateLimitHold() {
  const [rateLimited, setRateLimited] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timerRef.current), []);

  const holdIfRateLimited = useCallback((failure: PasskeyFailure) => {
    if (failure.kind !== 'rate_limited') return;
    setRateLimited(true);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setRateLimited(false), (failure.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS) * 1000);
  }, []);

  return [rateLimited, holdIfRateLimited] as const;
}
