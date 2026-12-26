/**
 * Whether this wiki can use passkeys, decided from the configured public web
 * URL only: no DNS lookup and no database read.
 */
import net from 'node:net';

import type { PasskeyCapability, PasskeyUnavailableReason } from '@crowi/api-contract';
import type Crowi from 'src/crowi';
import type { UserDocument } from 'src/models/user';
import { createLogger } from 'src/util/logger';

const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

const unavailable = (reason: PasskeyUnavailableReason): PasskeyCapability => ({ available: false, reason });

export function resolvePasskeyCapability(crowi: Pick<Crowi, 'node_env' | 'getFederatedAuthPublicUrls'>): PasskeyCapability {
  const webUrl = crowi.getFederatedAuthPublicUrls()?.webUrl;
  if (!webUrl) return unavailable('PUBLIC_URL_UNAVAILABLE');
  let url: URL;
  try {
    url = new URL(webUrl);
  } catch {
    return unavailable('PUBLIC_URL_UNAVAILABLE');
  }

  const developmentLocalhost = crowi.node_env === 'development' && url.protocol === 'http:' && url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !developmentLocalhost) return unavailable('INSECURE_ORIGIN');

  const { hostname } = url;
  const labels = hostname.split('.');
  const invalid = hostname.startsWith('[') || net.isIP(hostname) !== 0 || hostname.length > 253 || !labels.every((label) => DNS_LABEL.test(label));
  if (invalid) return unavailable('INVALID_RP_ID');

  return { available: true, rpId: hostname, origin: url.origin };
}

/** May this account sign in with, or add, a passkey? `user.password` must have been selected. */
export function isPasskeyEligible(crowi: Crowi, user: Pick<UserDocument, 'status' | 'password' | 'isPasswordSet'>): boolean {
  return user.status === crowi.model('User').STATUS_ACTIVE && user.isPasswordSet();
}

/** Never fails the boot: a wiki with no usable URL simply offers no passkeys. */
export async function reportPasskeyCapabilityAtBoot(crowi: Crowi): Promise<void> {
  const logger = createLogger('crowi:service:passkey-capability');
  try {
    const capability = resolvePasskeyCapability(crowi);
    logger.info('passkey availability', {
      available: capability.available,
      ...(capability.available ? { rpId: capability.rpId, origin: capability.origin } : { reason: capability.reason }),
    });
    if (!capability.available) return;
    const otherRp = await crowi.model('User').countDocuments({ 'mfa.passkeys': { $elemMatch: { rpId: { $ne: capability.rpId } } } });
    if (otherRp > 0) {
      logger.warn('passkeys registered for another public URL cannot be used until it is restored', { accounts: otherRp });
    }
  } catch (error) {
    logger.warn('passkey availability could not be reported', { errorName: (error as Error).name });
  }
}
