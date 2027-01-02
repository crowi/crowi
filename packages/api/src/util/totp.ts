/** RFC 6238 TOTP (HMAC-SHA-1). The only file that imports `otplib`. */
import { generate, generateSecret, verify } from 'otplib';

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;

const CODE_PATTERN = new RegExp(`^\\d{${TOTP_DIGITS}}$`);
const ASCII_WHITESPACE = /[\t\n\v\f\r ]/g;

const PARAMS = { period: TOTP_PERIOD_SECONDS, digits: TOTP_DIGITS, algorithm: 'sha1' } as const;

/** 20 random bytes as unpadded Base32. */
export function generateTotpSecret(): string {
  return generateSecret();
}

export function timeStepOf(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
}

/**
 * Accepts the code of the current step or the one before it, and says which. The
 * step is chosen here, not by a library tolerance window, so a future step is
 * never accepted.
 */
export async function verifyTotp(secret: string, code: string, now: Date): Promise<{ matchedStep: number } | null> {
  const token = code.replace(ASCII_WHITESPACE, '');
  if (!CODE_PATTERN.test(token)) return null;
  const current = timeStepOf(now.getTime());
  for (const matchedStep of [current, current - 1]) {
    try {
      const result = await verify({ ...PARAMS, secret, token, epoch: matchedStep * TOTP_PERIOD_SECONDS, epochTolerance: 0 });
      if (result.valid) return { matchedStep };
    } catch {
      // A secret otplib refuses matches no code; its message is not surfaced.
      return null;
    }
  }
  return null;
}

/** The code of `now`'s step. For tests and fixtures only. */
export function generateTotpCode(secret: string, now: Date): Promise<string> {
  return generate({ ...PARAMS, secret, epoch: timeStepOf(now.getTime()) * TOTP_PERIOD_SECONDS });
}
