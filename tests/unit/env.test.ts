import { describe, expect, it } from 'vitest';

import { loadEnv } from '../../src/config/env.js';

const base = { DATABASE_URL: 'postgresql://user:pass@localhost:5432/zyro' };

describe('loadEnv', () => {
  it('applies safe defaults', () => {
    const env = loadEnv(base);
    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe(4000);
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:3000']);
    expect(env.TRUST_PROXY_HOPS).toBe(0);
  });

  it('splits CORS_ORIGINS', () => {
    const env = loadEnv({ ...base, CORS_ORIGINS: 'https://a.test, https://b.test,' });
    expect(env.CORS_ORIGINS).toEqual(['https://a.test', 'https://b.test']);
  });

  it('rejects a missing DATABASE_URL', () => {
    expect(() => loadEnv({})).toThrow(/DATABASE_URL/);
  });

  it('rejects a non-Postgres DATABASE_URL', () => {
    expect(() => loadEnv({ DATABASE_URL: 'mysql://u:p@localhost/db' })).toThrow(/DATABASE_URL/);
  });

  it('requires https origins in production', () => {
    expect(() =>
      loadEnv({ ...base, NODE_ENV: 'production', CORS_ORIGINS: 'http://shop.test' }),
    ).toThrow(/CORS_ORIGINS/);
  });

  it('never includes secret values in the error', () => {
    const secret = 'postgresql://user:SuperSecret@localhost:5432/zyro';
    try {
      loadEnv({ DATABASE_URL: secret, PORT: 'not-a-port' });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain('SuperSecret');
      expect(String(error)).toMatch(/PORT/);
    }
  });
});
