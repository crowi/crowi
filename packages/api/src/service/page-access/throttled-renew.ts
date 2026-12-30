import { AUTHORIZATION_OPERATION_LEASE_MS } from 'src/models/authorization-operation';
import type { LeaseRenewer } from './authorization-operation-types';

/**
 * A batch path renews its lease by time instead of before every write: a write sent through this renewer goes out
 * within a third of the lease of a successful renewal, counted from when that renewal was sent. A holder that lost
 * its lease therefore has to stall for more than the other two thirds mid-send to write after a takeover.
 */
const RENEW_INTERVAL_MS = AUTHORIZATION_OPERATION_LEASE_MS / 3;

export function createThrottledRenewer(renew: LeaseRenewer, now: () => number = () => performance.now()): LeaseRenewer {
  let renewedAt: number | null = null;
  // Concurrent callers share the renewal in flight.
  let inFlight: ReturnType<LeaseRenewer> | null = null;
  return () => {
    if (inFlight) return inFlight;
    const sentAt = now();
    if (renewedAt !== null && sentAt - renewedAt < RENEW_INTERVAL_MS) return Promise.resolve('ok' as const);
    inFlight = renew()
      .then((result) => {
        renewedAt = result === 'ok' ? sentAt : null;
        return result;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
}
