import { beforeEach, describe, expect, it } from 'vitest';

import type { ErrorBody } from '../../src/middleware/error-handler.js';
import {
  browser,
  buildAuthApp,
  createStaff,
  CUSTOMER_PASSWORD,
  signInCustomer,
  STAFF_PASSWORD,
  tokenFromLastEmail,
  WEB_ORIGIN,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';

const code = (res: { body: unknown }) => (res.body as ErrorBody).error.code;

beforeEach(async () => {
  await resetDatabase();
});

const PASSWORD = 'shopper password 1';

function register(
  b: Awaited<ReturnType<typeof browser>>,
  email = 'shopper@example.test',
  password = PASSWORD,
) {
  return b.post('/auth/register', { name: ' Rahim Uddin ', email, password });
}

describe('email and password sign-up', () => {
  it('creates the customer, signs them in and sends no email', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    const res = await register(b, ' Shopper@Example.TEST ');
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      user: { email: 'shopper@example.test', name: 'Rahim Uddin' },
    });
    expect(t.mailer.sent).toHaveLength(0);

    const me = await b.get('/auth/session');
    expect(me.body).toMatchObject({ user: { email: 'shopper@example.test' } });
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'shopper@example.test' } });
    expect(user.role).toBe('CUSTOMER');
    expect(user.emailVerifiedAt).toBeNull();
    expect(user.passwordHash).toMatch(/^\$argon2id\$/);
  });

  it('refuses a password shorter than 8 characters', async () => {
    const t = buildAuthApp();
    const res = await register(await browser(t.app), 'short@example.test', 'seven77');
    expect(res.status).toBe(400);
    expect(code(res)).toBe('VALIDATION_FAILED');
    expect(await prisma.user.count()).toBe(0);
  });

  it('refuses an address that already has an account, without touching it', async () => {
    const t = buildAuthApp();
    const staff = await createStaff();
    const before = await prisma.user.findUniqueOrThrow({ where: { id: staff.id } });
    const res = await register(await browser(t.app), staff.email ?? '');
    expect(res.status).toBe(409);
    expect(code(res)).toBe('EMAIL_TAKEN');
    const after = await prisma.user.findUniqueOrThrow({ where: { id: staff.id } });
    expect(after.passwordHash).toBe(before.passwordHash);
  });

  it('refuses to add a password to a Google account by signing up again', async () => {
    const t = buildAuthApp();
    await prisma.user.create({
      data: { email: 'g@example.test', name: 'G', googleId: 'g-1', emailVerifiedAt: new Date() },
    });
    const res = await register(await browser(t.app), 'g@example.test');
    expect(code(res)).toBe('EMAIL_TAKEN');
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'g@example.test' } });
    expect(user.passwordHash).toBeNull();
  });

  it('rate-limits sign-ups per IP', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    for (let i = 0; i < 10; i += 1) await register(b, `n${String(i)}@example.test`).expect(201);
    const blocked = await register(b, 'n10@example.test');
    expect(blocked.status).toBe(429);
  });
});

describe('email and password log in', () => {
  it('signs in with the right password, whatever the email case', async () => {
    const t = buildAuthApp();
    await register(await browser(t.app)).expect(201);
    const b = await browser(t.app);
    const res = await b.post('/auth/login', { email: 'SHOPPER@example.test', password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ user: { email: 'shopper@example.test' } });
    expect((await b.get('/auth/session')).body).toMatchObject({ user: { name: 'Rahim Uddin' } });
  });

  it('gives one generic error for a wrong password, an unknown email and a password-less account', async () => {
    const t = buildAuthApp();
    await register(await browser(t.app)).expect(201);
    await prisma.user.create({ data: { email: 'old@example.test', name: 'Old' } });
    const b = await browser(t.app);
    const wrong = await b.post('/auth/login', { email: 'shopper@example.test', password: 'nope' });
    const unknown = await b.post('/auth/login', {
      email: 'nobody@example.test',
      password: PASSWORD,
    });
    const noPassword = await b.post('/auth/login', {
      email: 'old@example.test',
      password: PASSWORD,
    });
    for (const res of [wrong, unknown, noPassword]) {
      expect(res.status).toBe(401);
      expect(code(res)).toBe('INVALID_CREDENTIALS');
    }
    expect((await b.get('/auth/session')).body).toEqual({ user: null });
  });

  it('does not sign staff or disabled accounts in to the storefront', async () => {
    const t = buildAuthApp();
    const staff = await createStaff();
    await register(await browser(t.app), 'gone@example.test').expect(201);
    await prisma.user.update({ where: { email: 'gone@example.test' }, data: { isActive: false } });
    const b = await browser(t.app);
    const asStaff = await b.post('/auth/login', { email: staff.email, password: STAFF_PASSWORD });
    const disabled = await b.post('/auth/login', {
      email: 'gone@example.test',
      password: PASSWORD,
    });
    expect(code(asStaff)).toBe('INVALID_CREDENTIALS');
    expect(code(disabled)).toBe('INVALID_CREDENTIALS');
  });

  it('locks password sign-in for an email after 5 wrong passwords', async () => {
    const t = buildAuthApp();
    await register(await browser(t.app)).expect(201);
    const b = await browser(t.app);
    for (let i = 0; i < 5; i += 1) {
      await b.post('/auth/login', { email: 'shopper@example.test', password: 'wrong' }).expect(401);
    }
    const locked = await b.post('/auth/login', {
      email: 'shopper@example.test',
      password: PASSWORD,
    });
    expect(locked.status).toBe(429);
    expect(code(locked)).toBe('RATE_LIMITED');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('never writes the email address or the password to the logs', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    await register(b, 'private@example.test').expect(201);
    await b.post('/auth/login', { email: 'private@example.test', password: PASSWORD }).expect(200);
    const logs = t.lines().join('\n');
    expect(logs).not.toContain('private@example.test');
    expect(logs).not.toContain(PASSWORD);
  });
});

describe('forgotten password', () => {
  it('emails a reset link; the new password works, the old one and every session end', async () => {
    const t = buildAuthApp();
    const first = await browser(t.app);
    await register(first).expect(201);

    const b = await browser(t.app);
    await b.post('/auth/password/forgot', { email: 'shopper@example.test' }).expect(202);
    expect(t.mailer.last()?.text).toContain(`${WEB_ORIGIN}/reset-password#token=`);
    const token = tokenFromLastEmail(t.mailer);
    await b.post('/auth/password/reset', { token, password: 'a brand new one' }).expect(200);

    expect(code(await first.get('/auth/session'))).toBe('SESSION_INVALID');
    await b.post('/auth/login', { email: 'shopper@example.test', password: PASSWORD }).expect(401);
    await b
      .post('/auth/login', { email: 'shopper@example.test', password: 'a brand new one' })
      .expect(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'shopper@example.test' } });
    expect(user.emailVerifiedAt).not.toBeNull();

    const again = await b.post('/auth/password/reset', { token, password: 'another one!' });
    expect(code(again)).toBe('RESET_LINK_INVALID');
  });

  it('lets a Google or older email-link account add its first password', async () => {
    const t = buildAuthApp();
    await prisma.user.create({
      data: { email: 'old@example.test', name: 'Old', emailVerifiedAt: new Date() },
    });
    const b = await browser(t.app);
    await b.post('/auth/password/forgot', { email: 'old@example.test' }).expect(202);
    await b
      .post('/auth/password/reset', {
        token: tokenFromLastEmail(t.mailer),
        password: 'first password',
      })
      .expect(200);
    await b
      .post('/auth/login', { email: 'old@example.test', password: 'first password' })
      .expect(200);
  });

  it('answers the same for unknown and staff addresses and sends them nothing', async () => {
    const t = buildAuthApp();
    const staff = await createStaff();
    const b = await browser(t.app);
    await b.post('/auth/password/forgot', { email: 'nobody@example.test' }).expect(202);
    await b.post('/auth/password/forgot', { email: staff.email }).expect(202);
    expect(t.mailer.sent).toHaveLength(0);
  });

  it('does not accept a staff reset link on the storefront', async () => {
    const t = buildAuthApp();
    const staff = await createStaff();
    const b = await browser(t.app);
    await b.post('/admin/auth/password/forgot', { email: staff.email }).expect(202);
    const res = await b.post('/auth/password/reset', {
      token: tokenFromLastEmail(t.mailer),
      password: 'customer style',
    });
    expect(code(res)).toBe('RESET_LINK_INVALID');
    const reset = await prisma.passwordReset.findFirstOrThrow();
    expect(reset.usedAt).toBeNull();
  });

  it('rejects a malformed token', async () => {
    const t = buildAuthApp();
    const res = await (
      await browser(t.app)
    ).post('/auth/password/reset', {
      token: 'short',
      password: 'long enough',
    });
    expect(code(res)).toBe('VALIDATION_FAILED');
  });
});

describe('account password', () => {
  it('changes the password with the current one and signs out other devices', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    await register(b).expect(201);
    const other = await signInCustomer(t, 'shopper@example.test');

    expect((await b.get('/account/security')).body).toEqual({ hasPassword: true, google: false });
    const wrong = await b.post('/account/password', {
      currentPassword: 'not it',
      newPassword: 'changed password',
    });
    expect(code(wrong)).toBe('WRONG_PASSWORD');
    const missing = await b.post('/account/password', { newPassword: 'changed password' });
    expect(code(missing)).toBe('WRONG_PASSWORD');

    await b
      .post('/account/password', { currentPassword: PASSWORD, newPassword: 'changed password' })
      .expect(200);
    expect((await b.get('/auth/session')).body).toMatchObject({ user: { name: 'Rahim Uddin' } });
    expect(code(await other.get('/auth/session'))).toBe('SESSION_INVALID');
  });

  it('lets a Google-only customer set a first password without a current one', async () => {
    const t = buildAuthApp();
    const { b, state } = await (async () => {
      const br = await browser(t.app);
      const start = await br.get('/auth/google/start');
      const st = new URL(String(start.headers.location)).searchParams.get('state') ?? '';
      return { b: br, state: st };
    })();
    await b.get(`/auth/google/callback?code=abc&state=${state}`).expect(303);
    expect((await b.get('/account/security')).body).toEqual({ hasPassword: false, google: true });
    await b.post('/account/password', { newPassword: 'my new password' }).expect(200);
    const fresh = await browser(t.app);
    await fresh
      .post('/auth/login', { email: 'shopper@example.test', password: 'my new password' })
      .expect(200);
  });

  it('needs a signed-in customer', async () => {
    const t = buildAuthApp();
    const res = await (
      await browser(t.app)
    ).post('/account/password', { newPassword: 'whatever1' });
    expect(res.status).toBe(401);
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

  it('removes a password set by someone who signed up with the address before its owner', async () => {
    const t = buildAuthApp();
    const squatter = await signInCustomer(t, 'shopper@example.test');
    const { b, state } = await startGoogle(t);
    await b.get(`/auth/google/callback?code=abc&state=${state}`).expect(303);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'shopper@example.test' } });
    expect(user.passwordHash).toBeNull();
    expect(user.emailVerifiedAt).not.toBeNull();
    expect(code(await squatter.get('/auth/session'))).toBe('SESSION_INVALID');
    const login = await (
      await browser(t.app)
    ).post('/auth/login', {
      email: 'shopper@example.test',
      password: CUSTOMER_PASSWORD,
    });
    expect(code(login)).toBe('INVALID_CREDENTIALS');
  });

  it('keeps the password of a verified customer when Google is linked', async () => {
    const t = buildAuthApp();
    await signInCustomer(t, 'shopper@example.test');
    await prisma.user.update({
      where: { email: 'shopper@example.test' },
      data: { emailVerifiedAt: new Date() },
    });
    const { b, state } = await startGoogle(t);
    await b.get(`/auth/google/callback?code=abc&state=${state}`).expect(303);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'shopper@example.test' } });
    expect(user.passwordHash).not.toBeNull();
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
