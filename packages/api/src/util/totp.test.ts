import { generateTotpCode, generateTotpSecret, timeStepOf, verifyTotp } from './totp';

// RFC 6238 Appendix B (SHA-1): the last six digits of each published 8-digit value.
const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const PREVIOUS = { step: 37037036, code: '081804' }; // T = 1111111109
const CURRENT = { step: 37037037, code: '050471' }; // T = 1111111111

describe('util/totp', () => {
  const at = (step: number, offsetMs = 0) => new Date(step * 30_000 + offsetMs);

  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
  ])('accepts the RFC 6238 value at %i', async (seconds, code) => {
    expect(await verifyTotp(SECRET, code, new Date(seconds * 1000))).toEqual({ matchedStep: timeStepOf(seconds * 1000) });
  });

  it('accepts the current step and the previous one only', async () => {
    const now = at(CURRENT.step, 1000);
    expect(await verifyTotp(SECRET, CURRENT.code, now)).toEqual({ matchedStep: CURRENT.step });
    expect(await verifyTotp(SECRET, PREVIOUS.code, now)).toEqual({ matchedStep: PREVIOUS.step });
    // One step ahead, and two behind.
    expect(await verifyTotp(SECRET, CURRENT.code, at(PREVIOUS.step))).toBeNull();
    expect(await verifyTotp(SECRET, PREVIOUS.code, at(CURRENT.step + 1))).toBeNull();
  });

  it('moves the window exactly at the step boundary', async () => {
    const before = at(CURRENT.step, -1);
    expect(await verifyTotp(SECRET, PREVIOUS.code, before)).toEqual({ matchedStep: PREVIOUS.step });
    expect(await verifyTotp(SECRET, CURRENT.code, before)).toBeNull();
    const after = at(CURRENT.step);
    expect(await verifyTotp(SECRET, CURRENT.code, after)).toEqual({ matchedStep: CURRENT.step });
    expect(await verifyTotp(SECRET, PREVIOUS.code, after)).toEqual({ matchedStep: PREVIOUS.step });
  });

  it('ignores ASCII spaces and treats anything but six digits, or an unusable secret, as a mismatch', async () => {
    const now = at(CURRENT.step);
    expect(await verifyTotp(SECRET, ' 050 471 ', now)).toEqual({ matchedStep: CURRENT.step });
    for (const code of ['', '05047', '0504710', '05047a', '０５０４７１']) expect(await verifyTotp(SECRET, code, now)).toBeNull();
    expect(await verifyTotp('A', CURRENT.code, now)).toBeNull();
  });

  it('generates a 160-bit Base32 secret whose code verifies', async () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    const now = new Date();
    expect(await verifyTotp(secret, await generateTotpCode(secret, now), now)).toEqual({ matchedStep: timeStepOf(now.getTime()) });
  });
});
