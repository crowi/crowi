/** The `otpauth://` URI an authenticator app reads from the enrollment QR code. */
import { TOTP_DIGITS, TOTP_PERIOD_SECONDS } from './totp';

export interface OtpauthTotpInput {
  issuer: string;
  account: string;
  /** Unpadded Base32, so it needs no escaping. */
  secret: string;
}

export function buildOtpauthUri({ issuer, account, secret }: OtpauthTotpInput): string {
  const encodedIssuer = encodeURIComponent(issuer);
  return `otpauth://totp/${encodedIssuer}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodedIssuer}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_SECONDS}`;
}
