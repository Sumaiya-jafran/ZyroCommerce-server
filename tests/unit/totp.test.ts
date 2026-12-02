import { describe, expect, it } from 'vitest';

import {
  base32Decode,
  base32Encode,
  matchTotp,
  newTotpSecret,
  otpauthUrl,
  stepAt,
  totpCode,
  TotpSecretBox,
} from '../../src/modules/auth/totp.js';

// RFC 6238 appendix B, SHA-1 rows: the shared secret is the ASCII text "12345678901234567890".
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
const RFC_ROWS: [number, string][] = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
];

describe('TOTP', () => {
  it.each(RFC_ROWS)('matches the RFC 6238 test vector at %i seconds', (seconds, expected) => {
    expect(totpCode(RFC_SECRET, stepAt(new Date(seconds * 1000)), 8)).toBe(expected);
  });

  it('round-trips base32 and makes 32-character secrets', () => {
    const bytes = Buffer.from([0, 1, 2, 250, 255, 7, 9]);
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
    expect(newTotpSecret()).toMatch(/^[A-Z2-7]{32}$/);
  });

  it('accepts one step of clock drift and refuses a code already used', () => {
    const secret = newTotpSecret();
    const now = new Date('2026-12-02T10:00:10Z');
    const step = stepAt(now);
    expect(matchTotp(secret, totpCode(secret, step), now, null)).toBe(step);
    expect(matchTotp(secret, totpCode(secret, step - 1), now, null)).toBe(step - 1);
    expect(matchTotp(secret, totpCode(secret, step + 1), now, null)).toBe(step + 1);
    expect(matchTotp(secret, totpCode(secret, step - 2), now, null)).toBeNull();
    expect(matchTotp(secret, totpCode(secret, step), now, step)).toBeNull();
    expect(matchTotp(secret, 'abcdef', now, null)).toBeNull();
  });

  it('builds the link authenticator apps read', () => {
    expect(otpauthUrl('ABC', 'owner@shop.test', 'ZyroCommerce')).toBe(
      'otpauth://totp/ZyroCommerce:owner%40shop.test?secret=ABC&issuer=ZyroCommerce&algorithm=SHA1&digits=6&period=30',
    );
  });

  it('stores secrets encrypted and refuses tampering', () => {
    const box = new TotpSecretBox('x'.repeat(40));
    const sealed = box.seal('JBSWY3DPEHPK3PXP');
    expect(sealed).not.toContain('JBSWY3DPEHPK3PXP');
    expect(box.open(sealed)).toBe('JBSWY3DPEHPK3PXP');
    expect(() => new TotpSecretBox('y'.repeat(40)).open(sealed)).toThrow();
  });
});
