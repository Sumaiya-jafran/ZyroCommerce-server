import { describe, expect, it } from 'vitest';

import { pkceChallenge } from '../../src/lib/crypto.js';
import { RateLimitError } from '../../src/lib/errors.js';
import {
  MemoryRateLimitStore,
  RateLimiter,
  type RateLimitStore,
} from '../../src/lib/rate-limit.js';
import { AccessTokenCodec } from '../../src/modules/auth/access-token.js';
import { OAuthStateCodec } from '../../src/modules/auth/oauth-state.js';
import { safeReturnTo } from '../../src/modules/auth/return-to.js';
import { captureLogger } from '../helpers/log-capture.js';

const SECRET = 'unit-test-secret-that-is-at-least-32-chars';
const claims = {
  sessionId: '01900000-0000-7000-8000-000000000001',
  userId: '01900000-0000-7000-8000-000000000002',
  kind: 'CUSTOMER' as const,
  exp: 2_000,
};

describe('access tokens', () => {
  const codec = new AccessTokenCodec(SECRET);

  it('round-trips claims before expiry', () => {
    const token = codec.sign(claims);
    expect(token).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(codec.verify(token, 1_999)).toEqual({ ok: true, claims });
    expect(codec.verify(codec.sign({ ...claims, kind: 'ADMIN' }), 1_000)).toMatchObject({
      ok: true,
      claims: { kind: 'ADMIN' },
    });
  });

  it('reports expiry separately from tampering', () => {
    expect(codec.verify(codec.sign(claims), 2_000)).toEqual({ ok: false, reason: 'expired' });
  });

  it('rejects a changed payload, a token from another secret, and junk', () => {
    const token = codec.sign(claims);
    const [v, , sig] = token.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ sid: 'x', uid: 'y', k: 'A', exp: 9_999 }),
    ).toString('base64url');
    expect(codec.verify(`${v ?? ''}.${forgedPayload}.${sig ?? ''}`, 1)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(new AccessTokenCodec(`${SECRET}-other`).verify(token, 1)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    for (const junk of ['', 'v1', 'v1.a.b.c', 'v2.a.b', 'v1.!!!.???']) {
      expect(codec.verify(junk, 1).ok).toBe(false);
    }
  });
});

describe('OAuth state cookie', () => {
  const codec = new OAuthStateCodec(SECRET);
  const value = { state: 's', verifier: 'v', nonce: 'n', returnTo: '/account', exp: 5_000 };

  it('round-trips and expires', () => {
    const raw = codec.encode(value);
    expect(codec.decode(raw, 4_999)).toEqual(value);
    expect(codec.decode(raw, 5_000)).toBeUndefined();
  });

  it('rejects a modified cookie', () => {
    const raw = codec.encode(value);
    const [, sig] = raw.split('.');
    const other = Buffer.from(JSON.stringify({ ...value, returnTo: '/evil' })).toString(
      'base64url',
    );
    expect(codec.decode(`${other}.${sig ?? ''}`, 1)).toBeUndefined();
    expect(codec.decode('garbage', 1)).toBeUndefined();
  });
});

describe('PKCE', () => {
  it('matches the RFC 7636 appendix B example', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });
});

describe('safeReturnTo', () => {
  it.each([
    ['/account/orders?page=2', '/account/orders?page=2'],
    ['/products/argentina-home#reviews', '/products/argentina-home#reviews'],
    [undefined, '/account'],
    ['https://evil.example', '/account'],
    ['//evil.example', '/account'],
    ['/\\evil.example', '/account'],
    ['/ok\nSet-Cookie: x', '/account'],
    ['javascript:alert(1)', '/account'],
    ['account', '/account'],
  ])('%s -> %s', (input, expected) => {
    expect(safeReturnTo(input)).toBe(expected);
  });
});

describe('rate limiter', () => {
  const rule = { name: 'test', limit: 2, windowSeconds: 60 };

  it('allows the limit, then throws 429 until the window resets', async () => {
    let now = 0;
    const limiter = new RateLimiter(new MemoryRateLimitStore(() => now), captureLogger().logger);
    await limiter.hit(rule, 'a');
    await limiter.hit(rule, 'a');
    const error = await limiter.hit(rule, 'a').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect((error as RateLimitError).retryAfterSeconds).toBe(60);
    await limiter.hit(rule, 'b');
    now = 60_000;
    await expect(limiter.hit(rule, 'a')).resolves.toBeUndefined();
  });

  it('check() blocks at the limit without counting', async () => {
    const limiter = new RateLimiter(new MemoryRateLimitStore(() => 0), captureLogger().logger);
    await limiter.check(rule, 'x');
    await limiter.hit(rule, 'x');
    await limiter.check(rule, 'x');
    await limiter.hit(rule, 'x');
    await expect(limiter.check(rule, 'x')).rejects.toBeInstanceOf(RateLimitError);
    await limiter.reset(rule, 'x');
    await expect(limiter.check(rule, 'x')).resolves.toBeUndefined();
  });

  it('hashes identifiers so emails never reach the store', () => {
    const key = RateLimiter.key(rule, 'Rahim@Example.com');
    expect(key).toMatch(/^rl:test:[0-9a-f]{64}$/);
    expect(key).toBe(RateLimiter.key(rule, 'rahim@example.com'));
  });

  it('allows requests and logs a warning when the store is down', async () => {
    const broken: RateLimitStore = {
      increment: () => Promise.reject(new Error('ECONNREFUSED')),
      peek: () => Promise.reject(new Error('ECONNREFUSED')),
      reset: () => Promise.reject(new Error('ECONNREFUSED')),
    };
    const capture = captureLogger();
    const limiter = new RateLimiter(broken, capture.logger);
    await expect(limiter.hit(rule, 'a')).resolves.toBeUndefined();
    await expect(limiter.check(rule, 'a')).resolves.toBeUndefined();
    expect(capture.lines().join('\n')).toContain('Rate limit store unavailable');
  });
});
