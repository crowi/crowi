import { canonicalizeBackupCode, generateBackupCodes, hashBackupCode, matchBackupCodeHash } from './backup-code';

describe('util/backup-code', () => {
  it('generates 10 distinct Base32 codes of 160 bits in groups of 4', () => {
    const codes = generateBackupCodes();
    expect(new Set(codes).size).toBe(10);
    // 20 bytes are 32 Base32 characters.
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){7}$/);
  });

  it('drops separators and upper-cases without mapping look-alikes', () => {
    expect(canonicalizeBackupCode(' abcd-ef2g\t\r\n\v\fhijk ')).toBe('ABCDEF2GHIJK');
    expect(canonicalizeBackupCode('o0i1l')).toBe('O0I1L');
    expect(canonicalizeBackupCode('ſı')).toBe('ſı');
  });

  it('hashes with SHA-256 and matches a code however it is typed', () => {
    expect(hashBackupCode('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const [code, other] = generateBackupCodes();
    const hash = hashBackupCode(canonicalizeBackupCode(code));
    expect(matchBackupCodeHash([hash], code.toLowerCase().replace(/-/g, ' '))).toBe(hash);
    expect(matchBackupCodeHash([hash], other)).toBeNull();
  });
});
