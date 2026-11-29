import { beforeEach, describe, expect, it } from 'vitest';

import type { ErrorBody } from '../../src/middleware/error-handler.js';
import {
  browser,
  buildAuthApp,
  createStaff,
  signInCustomer,
  tokenFromLastEmail,
  WEB_ORIGIN,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';

const code = (res: { body: unknown }) => (res.body as ErrorBody).error.code;

beforeEach(async () => {
  await resetDatabase();
});

describe('email sign-in link', () => {
  it('emails a link, signs in once, and creates the customer', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);

    const start = await b.post('/auth/email/start', {
      email: ' Shopper@Example.TEST ',
      returnTo: '/account/orders',
    });
    expect(start.status).toBe(202);
    expect(start.body).toEqual({ status: 'accepted' });
    const mail = t.mailer.last();
    expect(mail?.to).toBe('shopper@example.test');
    expect(mail?.text).toContain(`${WEB_ORIGIN}/auth/verify#token=`);
    expect(mail?.text).toContain('returnTo=%2Faccount%2Forders');

    const token = tokenFromLastEmail(t.mailer);
    const stored = await prisma.magicLinkToken.findFirstOrThrow();
    expect(stored.tokenHash).not.toBe(token);

    const verify = await b.post('/auth/email/verify', { token });
    expect(verify.status).toBe(200);
    expect(verify.body).toMatchObject({ user: { email: 'shopper@example.test', name: 'shopper' } });
    const cookies = String(verify.headers['set-cookie']);
    expect(cookies).toMatch(/zc_at=.*HttpOnly.*SameSite=Strict/);
    expect(cookies).toMatch(/zc_rt=.*Path=\/auth/);

    const session = await b.get('/auth/session');
    expect(session.body).toMatchObject({ user: { email: 'shopper@example.test' } });
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'shopper@example.test' } });
    expect(user.role).toBe('CUSTOMER');
    expect(user.emailVerifiedAt).not.toBeNull();

    const again = await (await browser(t.app)).post('/auth/email/verify', { token });
    expect(again.status).toBe(400);
    expect(code(again)).toBe('LINK_INVALID');
  });

  it('rejects an expired link', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    await b.post('/auth/email/start', { email: 'late@example.test' }).expect(202);
    t.clock.advanceSeconds(15 * 60 + 1);
    const res = await b.post('/auth/email/verify', { token: tokenFromLastEmail(t.mailer) });
    expect(code(res)).toBe('LINK_INVALID');
  });

  it('lets only one of two parallel uses of a link succeed', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    await b.post('/auth/email/start', { email: 'race@example.test' }).expect(202);
    const token = tokenFromLastEmail(t.mailer);
    const [first, second] = await Promise.all([
      b.post('/auth/email/verify', { token }),
      (await browser(t.app)).post('/auth/email/verify', { token }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 400]);
    expect(await prisma.user.count()).toBe(1);
  });

  it('expires older links once one is used', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    await b.post('/auth/email/start', { email: 'two@example.test' }).expect(202);
    const older = tokenFromLastEmail(t.mailer);
    await b.post('/auth/email/start', { email: 'two@example.test' }).expect(202);
    await b.post('/auth/email/verify', { token: tokenFromLastEmail(t.mailer) }).expect(200);
    expect(code(await b.post('/auth/email/verify', { token: older }))).toBe('LINK_INVALID');
  });

  it('answers the same for staff addresses but sends them nothing', async () => {
    const t = buildAuthApp();
    const staff = await createStaff();
    const b = await browser(t.app);
    const res = await b.post('/auth/email/start', { email: staff.email });
    expect(res.status).toBe(202);
    expect(t.mailer.sent).toHaveLength(0);
  });

  it('rate-limits link requests per address with Retry-After', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    for (let i = 0; i < 5; i += 1)
      await b.post('/auth/email/start', { email: 'spam@example.test' }).expect(202);
    const blocked = await b.post('/auth/email/start', { email: 'spam@example.test' });
    expect(blocked.status).toBe(429);
    expect(code(blocked)).toBe('RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(t.mailer.sent).toHaveLength(5);
  });

  it('never writes the email address or the token to the logs', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    await b.post('/auth/email/start', { email: 'private@example.test' }).expect(202);
    const token = tokenFromLastEmail(t.mailer);
    await b.post('/auth/email/verify', { token }).expect(200);
    const logs = t.lines().join('\n');
    expect(logs).not.toContain('private@example.test');
    expect(logs).not.toContain(token);
  });

  it('rejects a malformed token without touching the database', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    const res = await b.post('/auth/email/verify', { token: 'short' });
    expect(res.status).toBe(400);
    expect(code(res)).toBe('VALIDATION_FAILED');
  });
});

describe('Google sign-in', () => {
  async function startGoogle(t: ReturnType<typeof buildAuthApp>, returnTo = '/account') {
    const b = await browser(t.app);
    const start = await b.get(`/auth/google/start?returnTo=${encodeURIComponent(returnTo)}`);
    expect(start.status).toBe(303);
    expect(start.headers.location).toMatch(/^https:\/\/accounts\.google\.test\/auth\?state=/);
    const state = new URL(String(start.headers.location)).searchParams.get('state') ?? '';
    return { b, state };
  }

  it('creates a customer and redirects to the storefront', async () => {
    const t = buildAuthApp();
    const { b, state } = await startGoogle(t, '/account/orders');
    expect(t.google.lastChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const cb = await b.get(`/auth/google/callback?code=abc&state=${state}&scope=email&authuser=0`);
    expect(cb.status).toBe(303);
    expect(cb.headers.location).toBe(`${WEB_ORIGIN}/account/orders`);
    const me = await b.get('/auth/session');
    expect(me.body).toMatchObject({ user: { email: 'shopper@example.test', name: 'Rahim Uddin' } });
    const user = await prisma.user.findUniqueOrThrow({ where: { googleId: 'google-sub-1' } });
    expect(user.role).toBe('CUSTOMER');
  });

  it('links Google to an existing customer with the same verified email', async () => {
    const t = buildAuthApp();
    await signInCustomer(t, 'shopper@example.test');
    const { b, state } = await startGoogle(t);
    await b.get(`/auth/google/callback?code=abc&state=${state}`).expect(303);
    expect(await prisma.user.count()).toBe(1);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'shopper@example.test' } });
    expect(user.googleId).toBe('google-sub-1');
  });

  it('refuses a callback whose state does not match the cookie', async () => {
    const t = buildAuthApp();
    const { b } = await startGoogle(t);
    const cb = await b.get('/auth/google/callback?code=abc&state=forged');
    expect(cb.headers.location).toBe(`${WEB_ORIGIN}/login?error=google_failed`);
    expect(t.google.codes).toHaveLength(0);
  });

  it('refuses a callback without the state cookie (another browser)', async () => {
    const t = buildAuthApp();
    const { state } = await startGoogle(t);
    const other = await browser(t.app);
    const cb = await other.get(`/auth/google/callback?code=abc&state=${state}`);
    expect(cb.headers.location).toBe(`${WEB_ORIGIN}/login?error=google_failed`);
  });

  it('refuses an unverified Google email', async () => {
    const t = buildAuthApp();
    t.google.profile = { ...t.google.profile, emailVerified: false };
    const { b, state } = await startGoogle(t);
    const cb = await b.get(`/auth/google/callback?code=abc&state=${state}`);
    expect(cb.headers.location).toBe(`${WEB_ORIGIN}/login?error=google_email_unverified`);
    expect(await prisma.user.count()).toBe(0);
  });

  it('does not let Google sign a staff account in to the storefront', async () => {
    const t = buildAuthApp();
    const staff = await createStaff();
    t.google.profile = { ...t.google.profile, email: staff.email };
    const { b, state } = await startGoogle(t);
    const cb = await b.get(`/auth/google/callback?code=abc&state=${state}`);
    expect(cb.headers.location).toBe(`${WEB_ORIGIN}/login?error=account_unavailable`);
  });

  it('reports a cancelled consent screen and a failed exchange', async () => {
    const t = buildAuthApp();
    const first = await startGoogle(t);
    const cancelled = await first.b.get(
      `/auth/google/callback?error=access_denied&state=${first.state}`,
    );
    expect(cancelled.headers.location).toBe(`${WEB_ORIGIN}/login?error=google_cancelled`);

    t.google.fail = true;
    const second = await startGoogle(t);
    const failed = await second.b.get(`/auth/google/callback?code=abc&state=${second.state}`);
    expect(failed.headers.location).toBe(`${WEB_ORIGIN}/login?error=google_failed`);
  });

  it('ignores an off-site returnTo', async () => {
    const t = buildAuthApp();
    const { b, state } = await startGoogle(t, '//evil.example/steal');
    const cb = await b.get(`/auth/google/callback?code=abc&state=${state}`);
    expect(cb.headers.location).toBe(`${WEB_ORIGIN}/account`);
  });

  it('sends the shopper back to the login page when Google is switched off', async () => {
    const t = buildAuthApp({ google: false });
    const b = await browser(t.app);
    const res = await b.get('/auth/google/start');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${WEB_ORIGIN}/login?error=google_unavailable`);
  });
});
