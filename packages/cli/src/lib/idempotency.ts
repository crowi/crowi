import { randomBytes } from 'node:crypto';

/**
 * Generate a fresh Idempotency-Key for one write operation: 32 hex characters,
 * within the server's `IDEMPOTENCY_KEY_PATTERN` (`/^[A-Za-z0-9_-]{16,128}$/`).
 * Hex rather than base64url because the CLI prints the key to be passed back as
 * `--idempotency-key <key>`, where a leading `-` reads as another option.
 *
 * Callers generate exactly one key per logical operation and pass it via
 * `AuthedFetchOptions.headers` — this module never calls `authedFetch`
 * itself, since only the caller knows which requests belong to the same
 * operation.
 */
export function newIdempotencyKey(): string {
  return randomBytes(16).toString('hex');
}
