'use client';

import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { PasskeyAttempt } from './passkey-browser';

export type PasskeyAttemptHandle = PasskeyAttempt & { cancel: () => void };

function createAttempt(isCurrent: (attempt: PasskeyAttemptHandle) => boolean): PasskeyAttemptHandle {
  const controller = new AbortController();
  let deadline = Number.POSITIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const attempt: PasskeyAttemptHandle = {
    signal: controller.signal,
    isExpired: () => Date.now() >= deadline,
    isActive: () => !controller.signal.aborted && isCurrent(attempt) && !attempt.isExpired(),
    setDeadline: (expiresIn, requestedAt) => {
      const next = requestedAt + expiresIn * 1000;
      if (next >= deadline) return;
      deadline = next;
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()));
    },
    cancel: () => {
      clearTimeout(timer);
      controller.abort();
    },
  };
  return attempt;
}

/** At most one passkey operation per screen: starting a new one, or leaving, ends the last. */
export function usePasskeyAttempt() {
  const currentRef = useRef<PasskeyAttemptHandle | null>(null);

  const cancel = useCallback(() => {
    currentRef.current?.cancel();
    currentRef.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  const begin = useCallback(() => {
    cancel();
    const attempt = createAttempt((candidate) => currentRef.current === candidate);
    currentRef.current = attempt;
    return attempt;
  }, [cancel]);

  return useMemo(() => ({ begin, cancel }), [begin, cancel]);
}
