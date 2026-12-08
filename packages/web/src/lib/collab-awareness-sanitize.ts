import { userColor } from './collab-user-color';
import type { CollabAwareness } from './use-collab-document';

const HSL_COLOR = /^hsl\((\d{1,3}) \d{1,3}% \d{1,3}%\)$/;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/**
 * The only cursor colors a peer may publish: what `userColor` produces, or `#rrggbb`. The cursor renderer concatenates
 * the value into a `style` string, so anything else could restyle the whole editor screen.
 */
export function isAcceptedCursorColor(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (HEX_COLOR.test(value)) return true;
  const hsl = HSL_COLOR.exec(value);
  return hsl !== null && Number(hsl[1]) < 360;
}

/**
 * Replace every remote peer's unacceptable cursor color with the color derived from its user id, inside the awareness
 * states themselves: the cursor renderer reads them directly. Install before any other `change` listener, since
 * listeners run in registration order. Returns the function that removes the listener.
 */
export function installRemoteAwarenessSanitizer(awareness: CollabAwareness): () => void {
  const sanitize = (): void => {
    for (const [clientId, state] of awareness.getStates()) {
      if (clientId === awareness.clientID) continue;
      const user: unknown = state.user;
      if (typeof user !== 'object' || user === null) continue;
      const fields = user as { id?: unknown; color?: unknown; colorLight?: unknown };
      if (isAcceptedCursorColor(fields.color) && isAcceptedCursorColor(fields.colorLight)) continue;
      const fallback = userColor(typeof fields.id === 'string' ? fields.id : '');
      if (!isAcceptedCursorColor(fields.color)) fields.color = fallback.color;
      if (!isAcceptedCursorColor(fields.colorLight)) fields.colorLight = fallback.colorLight;
    }
  };
  awareness.on('change', sanitize);
  return () => awareness.off('change', sanitize);
}
