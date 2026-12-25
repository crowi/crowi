/**
 * The account that opened the mounted editor, and the checks that keep other
 * accounts' credentials out of it. No React here: `api-client.ts` and the upload
 * helpers call these from outside the component tree.
 */

import { getAccessToken, getRefreshToken } from './auth-token';

/**
 * `two-factor-setup` and `sign-in-method-setup` ask for something to be set up; the others for signing in again, and
 * outrank them.
 */
export type ReauthReason = 'expired' | 'account-changed' | 'account-unknown' | 'two-factor-setup' | 'sign-in-method-setup';

export function isSetupReason(reason: ReauthReason): boolean {
  return reason === 'two-factor-setup' || reason === 'sign-in-method-setup';
}

/** `undefined`: no editor is mounted. `null`: mounted, but who opened it is unknown. */
let editorOwner: string | null | undefined;

export function getEditorOwner(): string | null | undefined {
  return editorOwner;
}

export function setEditorOwner(owner: string | null | undefined): void {
  editorOwner = owner;
}

/**
 * The claims of a JWT payload (no signature verification: they only tell whose
 * credential a token is, and of which kind). `null` when absent or unreadable.
 */
export function readClaims(token: string | null): { userId?: unknown; type?: unknown; amr?: unknown } | null {
  if (!token) return null;
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const b64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const json = atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '='));
    return JSON.parse(json) as { userId?: unknown; type?: unknown; amr?: unknown } | null;
  } catch {
    return null;
  }
}

/** The `userId` claim; `null` when absent or unreadable. */
export function readUserId(token: string | null): string | null {
  const userId = readClaims(token)?.userId;
  return typeof userId === 'string' && userId !== '' ? userId : null;
}

/** Whether the session of `token` may only set up a sign-in method (the `amr` claim the api gives it). */
export function needsSignInSetup(token: string | null): boolean {
  const amr = readClaims(token)?.amr;
  return Array.isArray(amr) && amr.includes('password_setup');
}

/**
 * Whether `token` may be sent now. Call it with the very value that goes on the
 * wire, with no `await` in between. A refusal inside an editor raises
 * `auth:session-expired` and leaves the stored token alone.
 */
export function allowEditorToken(token: string | null): boolean {
  if (editorOwner === undefined) return true;
  const userId = readUserId(token);
  if (editorOwner !== null && userId === editorOwner) return true;
  let reason: ReauthReason = 'account-changed';
  if (editorOwner === null) reason = 'account-unknown';
  else if (token === null) reason = 'expired';
  else if (userId === null) reason = 'account-unknown';
  window.dispatchEvent(new CustomEvent('auth:session-expired', { detail: { reason } }));
  return false;
}

/** Whether the stored token pair belongs to `owner` alone, so clearing it signs nobody else out. */
export function mayClearEditorTokens(owner: string | null | undefined = getEditorOwner()): boolean {
  if (owner === undefined) return true;
  if (owner === null) return false;
  const tokens = [getAccessToken(), getRefreshToken()].filter((token) => token !== null);
  return tokens.length > 0 && tokens.every((token) => readUserId(token) === owner);
}
