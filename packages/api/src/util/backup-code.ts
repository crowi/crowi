/** One-time backup codes for two-factor sign-in. Only their SHA-256 is stored. */
import crypto from 'node:crypto';

export const BACKUP_CODE_COUNT = 10;
export const BACKUP_CODE_BYTES = 20;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const SEPARATORS = /[-\t\n\v\f\r ]/g;

/** RFC 4648 Base32 without padding. */
function toBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Fresh codes in display form (groups of 4 joined by `-`). */
export function generateBackupCodes(): string[] {
  const codes = new Set<string>();
  while (codes.size < BACKUP_CODE_COUNT) {
    codes.add(
      toBase32(crypto.randomBytes(BACKUP_CODE_BYTES))
        .match(/.{1,4}/g)!
        .join('-'),
    );
  }
  return [...codes];
}

/** Drops separators and upper-cases ASCII only. Look-alike characters are not mapped onto each other. */
export function canonicalizeBackupCode(input: string): string {
  return input.replace(SEPARATORS, '').replace(/[a-z]/g, (c) => c.toUpperCase());
}

export function hashBackupCode(canonical: string): string {
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/** The stored hash `code` matches, or null. */
export function matchBackupCodeHash(hashes: readonly string[], code: string): string | null {
  const hash = hashBackupCode(canonicalizeBackupCode(code));
  return hashes.includes(hash) ? hash : null;
}
