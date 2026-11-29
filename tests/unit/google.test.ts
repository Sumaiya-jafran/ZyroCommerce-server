import { describe, expect, it } from 'vitest';

import { GoogleOAuthClient, GoogleOAuthError } from '../../src/modules/auth/google.js';

const NOW = new Date('2026-11-29T09:00:00Z');
const nowSeconds = Math.floor(NOW.getTime() / 1000);

function idToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part(claims)}.signature`;
}

const goodClaims = {
  iss: 'https://accounts.google.com',
  aud: 'client-123',
  sub: '1234567890',
  email: 'rahim@example.test',
  email_verified: true,
  name: 'Rahim',
  nonce: 'nonce-1',
  exp: nowSeconds + 300,
};

function client(
  response: { status?: number; body?: unknown },
  seen: { url?: string; body?: string } = {},
) {
  const fetchImpl = ((url: string, init: RequestInit) => {
    seen.url = url;
    seen.body = init.body as string;
    return Promise.resolve(
      new Response(JSON.stringify(response.body ?? {}), { status: response.status ?? 200 }),
    );
  }) as unknown as typeof fetch;
  return new GoogleOAuthClient({
    clientId: 'client-123',
    clientSecret: 'secret-xyz',
    fetchImpl,
    now: () => NOW,
  });
}

describe('Google OAuth client', () => {
  it('builds an authorization URL with PKCE, state, nonce and basic scopes only', () => {
    const url = new URL(
      client({}).authorizationUrl({
        state: 'st',
        nonce: 'no',
        codeChallenge: 'ch',
        redirectUri: 'http://localhost:4000/auth/google/callback',
      }),
    );
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'client-123',
      redirect_uri: 'http://localhost:4000/auth/google/callback',
      response_type: 'code',
      scope: 'openid email profile',
      state: 'st',
      nonce: 'no',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
  });

  it('exchanges the code with the verifier and returns the checked profile', async () => {
    const seen: { url?: string; body?: string } = {};
    const profile = await client({ body: { id_token: idToken(goodClaims) } }, seen).exchangeCode({
      code: 'code-1',
      codeVerifier: 'verifier-1',
      redirectUri: 'http://localhost:4000/auth/google/callback',
    });
    expect(seen.url).toBe('https://oauth2.googleapis.com/token');
    const form = new URLSearchParams(seen.body);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code_verifier')).toBe('verifier-1');
    expect(profile).toEqual({
      sub: '1234567890',
      email: 'rahim@example.test',
      emailVerified: true,
      name: 'Rahim',
      nonce: 'nonce-1',
    });
  });

  it.each([
    ['a foreign issuer', { iss: 'https://evil.example' }],
    ['another audience', { aud: 'someone-else' }],
    ['an expired token', { exp: nowSeconds - 1 }],
    ['no subject', { sub: '' }],
  ])('rejects %s', async (_label, override) => {
    const google = client({ body: { id_token: idToken({ ...goodClaims, ...override }) } });
    await expect(
      google.exchangeCode({ code: 'c', codeVerifier: 'v', redirectUri: 'r' }),
    ).rejects.toBeInstanceOf(GoogleOAuthError);
  });

  it('rejects a failed token exchange without reading the body', async () => {
    const google = client({ status: 400, body: { error: 'invalid_grant' } });
    await expect(
      google.exchangeCode({ code: 'c', codeVerifier: 'v', redirectUri: 'r' }),
    ).rejects.toThrow(/status 400/);
  });

  it('treats a missing email_verified as unverified', async () => {
    const { email_verified: _ignored, ...claims } = goodClaims;
    const profile = await client({ body: { id_token: idToken(claims) } }).exchangeCode({
      code: 'c',
      codeVerifier: 'v',
      redirectUri: 'r',
    });
    expect(profile.emailVerified).toBe(false);
  });
});
