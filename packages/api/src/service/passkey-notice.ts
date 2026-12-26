/**
 * The audit event and the mail that follow a committed passkey change. Neither
 * may fail the change, and neither carries a key name, credential or nonce.
 */
import Debug from 'debug';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { type SecurityEventKind, type SecurityEventMetadata, tryAppendSecurityEvent } from 'src/models/security-event';
import type { UserDocument } from 'src/models/user';

const debug = Debug('crowi:service:passkey-notice');

export function sendPasskeyNotice(crowi: Crowi, user: Pick<UserDocument, 'email' | 'lang'>, action: 'added' | 'removed'): void {
  crowi.trackSideEffect(
    (async () => {
      try {
        await crowi.getMailer().sendPasskeyNotice(user.email, user.lang, action);
      } catch (err) {
        debug('failed to send passkey notice: %s', (err as Error).name);
      }
    })(),
  );
}

export function appendPasskeyEvent(
  crowi: Crowi,
  input: {
    kind: Extract<SecurityEventKind, `passkey.${string}`>;
    userId: Types.ObjectId;
    actorId: Types.ObjectId | string | null;
    outcome?: 'succeeded' | 'failed';
    metadata: SecurityEventMetadata;
    reason?: string;
    operationId?: string;
  },
): Promise<boolean> {
  return tryAppendSecurityEvent(crowi, { ...input, outcome: input.outcome ?? 'succeeded' });
}

/**
 * One event and one mail for an account whose keys a recovery removed; nothing
 * when it had none. Returns whether the event was recorded (true when there was
 * nothing to record).
 */
export async function recordPasskeyRecovery(
  crowi: Crowi,
  input: {
    user: Pick<UserDocument, '_id' | 'email' | 'lang'>;
    removed: number;
    source: 'web' | 'admin' | 'operator';
    actorId: Types.ObjectId | string | null;
    reason?: string;
    operationId?: string;
    /** The operator CLI has no mailer running; it sends its own notice. */
    mail?: boolean;
  },
): Promise<boolean> {
  const { user, removed, source, actorId, reason, operationId, mail = true } = input;
  if (removed === 0) return true;
  if (mail) sendPasskeyNotice(crowi, user, 'removed');
  return appendPasskeyEvent(crowi, { kind: 'passkey.recovery', userId: user._id, actorId, metadata: { source }, reason, operationId });
}
