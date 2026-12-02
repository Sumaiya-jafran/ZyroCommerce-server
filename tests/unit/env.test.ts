import { describe, expect, it } from 'vitest';

import { createCouriers } from '../../src/bootstrap.js';
import { loadEnv } from '../../src/config/env.js';

const base = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/zyro',
  AUTH_SECRET: 'test-secret-that-is-at-least-32-characters-long',
};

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

  it('requires AUTH_SECRET of at least 32 characters', () => {
    expect(() => loadEnv({ DATABASE_URL: base.DATABASE_URL })).toThrow(/AUTH_SECRET/);
    expect(() => loadEnv({ ...base, AUTH_SECRET: 'short' })).toThrow(/AUTH_SECRET/);
  });

  it('requires both Google values or neither', () => {
    expect(() => loadEnv({ ...base, GOOGLE_CLIENT_ID: 'id' })).toThrow(/GOOGLE_CLIENT_SECRET/);
    const env = loadEnv({ ...base, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' });
    expect(env.GOOGLE_CLIENT_ID).toBe('id');
  });

  it('requires a Resend key for the resend driver', () => {
    expect(() => loadEnv({ ...base, MAIL_DRIVER: 'resend' })).toThrow(/RESEND_API_KEY/);
  });

  it('refuses unsafe auth settings in production', () => {
    const production = {
      ...base,
      NODE_ENV: 'production',
      CORS_ORIGINS: 'https://shop.test',
      WEB_ORIGIN: 'https://shop.test',
      API_PUBLIC_URL: 'https://api.shop.test',
    };
    expect(loadEnv(production).NODE_ENV).toBe('production');
    expect(() =>
      loadEnv({
        ...production,
        AUTH_SECRET: 'change-me-to-64-random-characters-before-production',
      }),
    ).toThrow(/AUTH_SECRET/);
    expect(() => loadEnv({ ...production, MAIL_DRIVER: 'memory' })).toThrow(/MAIL_DRIVER/);
    expect(() => loadEnv({ ...production, WEB_ORIGIN: 'http://shop.test' })).toThrow(/WEB_ORIGIN/);
    expect(() => loadEnv({ ...production, COURIER_MOCK: 'true' })).toThrow(/COURIER_MOCK/);
    expect(() => loadEnv({ ...production, ADMIN_TWO_FACTOR: 'optional' })).toThrow(
      /ADMIN_TWO_FACTOR/,
    );
    expect(loadEnv(production).ADMIN_TWO_FACTOR).toBe('required');
  });

  it('turns the test courier on outside production and off in production', () => {
    const base = {
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      AUTH_SECRET: 'x'.repeat(40),
    };
    const dev = loadEnv(base);
    expect(createCouriers(dev).has('MOCK')).toBe(true);
    expect(createCouriers(loadEnv({ ...base, COURIER_MOCK: 'false' })).has('MOCK')).toBe(false);
    const prod = { ...dev, NODE_ENV: 'production' as const, COURIER_MOCK: undefined };
    expect(createCouriers(prod).size).toBe(0);
  });
});
