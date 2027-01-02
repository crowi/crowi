/**
 * Why the server ended this session's editing: `'epoch-changed'` (close 4409 — a rename/trash/restore moved the Page
 * to a new lifecycle epoch), `'revoked'` (close 4403 — read or edit was lost), `'force-reload'` (the server's
 * `crowi:force-reload` message), `'unavailable'` (the connection was refused and the page is gone for this user). The
 * session stays readonly until a fresh token rebuilds the provider.
 */
export type CollabStopReason = 'epoch-changed' | 'revoked' | 'force-reload' | 'unavailable';

const STOP_CLOSE_CODES: Readonly<Record<number, CollabStopReason>> = { 4409: 'epoch-changed', 4403: 'revoked' };

export function stopReasonForCloseCode(code: number | undefined): CollabStopReason | undefined {
  return STOP_CLOSE_CODES[code ?? 0];
}
