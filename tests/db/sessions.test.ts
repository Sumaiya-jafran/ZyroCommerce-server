import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import type { ErrorBody } from '../../src/middleware/error-handler.js';
import {
  browser,
  buildAuthApp,
  createStaff,
  signInCustomer,
  signInStaff,
  tokenFromLastEmail,
  type AuthTestApp,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';

const code = (res: { body: unknown }) => (res.body as ErrorBody).error.code;

/** Reads a cookie value from a Set-Cookie response header. */
function cookieValue(res: { headers: Record<string, unknown> }, name: string): string | undefined {
  const header = res.headers['set-cookie'];
  const list = Array.isArray(header) ? (header as string[]) : [];
  const match = list.find((c) => c.startsWith(`${name}=`));
  return match?.split(';')[0]?.slice(name.length + 1);
}

async function signInCapturingRefresh(t: AuthTestApp) {
  const b = await browser(t.app);
  await b.post('/auth/email/start', { email: 'tabs@example.test' }).expect(202);
  const verify = await b
    .post('/auth/email/verify', { token: tokenFromLastEmail(t.mailer) })
    .expect(200);
  const refreshToken = cookieValue(verify, 'zc_rt');
  if (refreshToken === undefined) throw new Error('No refresh cookie');
  return { b, refreshToken };
}

function replayRefresh(t: AuthTestApp, csrfToken: string, refreshToken: string) {
  return request(t.app)
    .post('/auth/refresh')
    .set('Cookie', [`zc_csrf=${csrfToken}`, `zc_rt=${refreshToken}`])
    .set('x-csrf-token', csrfToken);
}

beforeEach(async () => {
  await resetDatabase();
});

describe('customer session lifecycle', () => {
  it('asks the client to refresh once the access token expires, then works again', async () => {
    const t = buildAuthApp();
    const b = await signInCustomer(t);
    t.clock.advanceSeconds(15 * 60 + 1);

    const stale = await b.get('/auth/session');
    expect(stale.status).toBe(401);
    expect(code(stale)).toBe('ACCESS_TOKEN_EXPIRED');

    await b.post('/auth/refresh').expect(200);
    const fresh = await b.get('/auth/session');
    expect(fresh.status).toBe(200);
    expect(fresh.body).toMatchObject({ user: { email: 'shopper@example.test' } });
  });

  it('rotates the refresh token and revokes the whole sign-in when an old one is replayed', async () => {
    const t = buildAuthApp();
    const { b, refreshToken } = await signInCapturingRefresh(t);
    const login = await prisma.session.findFirstOrThrow();

    await b.post('/auth/refresh').expect(200);
    expect(await prisma.session.count({ where: { familyId: login.familyId } })).toBe(2);
    const original = await prisma.session.findUniqueOrThrow({ where: { id: login.id } });
    expect(original.revokedReason).toBe('ROTATED');

    // A copied token is replayed after the grace window.
    t.clock.advanceSeconds(60);
    const replay = await replayRefresh(t, b.csrfToken, refreshToken);
    expect(replay.status).toBe(401);
    expect(code(replay)).toBe('SESSION_INVALID');

    expect(
      await prisma.session.count({ where: { familyId: login.familyId, revokedAt: null } }),
    ).toBe(0);
    expect(
      await prisma.session.count({
        where: { familyId: login.familyId, revokedReason: 'REUSE_DETECTED' },
      }),
    ).toBe(1);
    // The real browser is signed out too: its newest token belonged to the revoked family.
    expect(code(await b.get('/auth/session'))).toBe('SESSION_INVALID');
  });

  it('answers 409 to a parallel refresh inside the grace window instead of revoking', async () => {
    const t = buildAuthApp();
    const { b, refreshToken } = await signInCapturingRefresh(t);
    await b.post('/auth/refresh').expect(200);
    t.clock.advanceSeconds(5);
    const tabTwo = await replayRefresh(t, b.csrfToken, refreshToken);
    expect(tabTwo.status).toBe(409);
    expect(code(tabTwo)).toBe('REFRESH_CONFLICT');
    expect((await b.get('/auth/session')).status).toBe(200);
  });

  it('logs out and revokes the session row', async () => {
    const t = buildAuthApp();
    const b = await signInCustomer(t);
    const res = await b.post('/auth/logout');
    expect(res.status).toBe(200);
    expect(String(res.headers['set-cookie'])).toMatch(/zc_at=;/);
    const row = await prisma.session.findFirstOrThrow();
    expect(row.revokedReason).toBe('LOGOUT');
    expect((await b.get('/auth/session')).body).toEqual({ user: null });
  });

  it('ends the session at the absolute lifetime even with constant use', async () => {
    const t = buildAuthApp();
    const b = await signInCustomer(t);
    for (let day = 10; day <= 80; day += 10) {
      t.clock.advanceSeconds(10 * 24 * 3600);
      await b.post('/auth/refresh').expect(200);
    }
    t.clock.advanceSeconds(11 * 24 * 3600);
    expect(code(await b.post('/auth/refresh'))).toBe('SESSION_INVALID');
  });

  it('lists devices and signs one out; a revoked device is refused at once', async () => {
    const t = buildAuthApp();
    const phone = await signInCustomer(t);
    const laptop = await signInCustomer(t);

    const list = await laptop.get('/account/sessions');
    expect(list.status).toBe(200);
    const sessions = (list.body as { sessions: { id: string; current: boolean }[] }).sessions;
    expect(sessions).toHaveLength(2);
    const other = sessions.find((s) => !s.current);
    expect(other).toBeDefined();

    await laptop.del(`/account/sessions/${other?.id ?? ''}`).expect(200);
    expect(code(await phone.get('/account/sessions'))).toBe('SESSION_INVALID');
    expect((await laptop.get('/account/sessions')).status).toBe(200);
  });

  it("cannot revoke another customer's session", async () => {
    const t = buildAuthApp();
    const alice = await signInCustomer(t, 'alice@example.test');
    const bob = await signInCustomer(t, 'bob@example.test');
    const bobList = await bob.get('/account/sessions');
    const bobSession = (bobList.body as { sessions: { id: string }[] }).sessions[0]?.id ?? '';
    const res = await alice.del(`/account/sessions/${bobSession}`);
    expect(res.status).toBe(404);
    expect((await bob.get('/account/sessions')).status).toBe(200);
  });

  it('signs out every other device', async () => {
    const t = buildAuthApp();
    const one = await signInCustomer(t);
    const two = await signInCustomer(t);
    const res = await two.post('/account/sessions/revoke-others');
    expect(res.body).toEqual({ revoked: 1 });
    expect(code(await one.get('/account/sessions'))).toBe('SESSION_INVALID');
    expect((await two.get('/account/sessions')).status).toBe(200);
  });
});

describe('CSRF', () => {
  it('refuses a state-changing request without the token', async () => {
    const t = buildAuthApp();
    const b = await signInCustomer(t);
    const res = await b.agent.post('/auth/logout');
    expect(res.status).toBe(403);
    expect(code(res)).toBe('CSRF_FAILED');
  });

  it('refuses a token that does not match the cookie', async () => {
    const t = buildAuthApp();
    const b = await signInCustomer(t);
    const res = await b.agent.post('/auth/logout').set('x-csrf-token', 'x'.repeat(43));
    expect(code(res)).toBe('CSRF_FAILED');
  });

  it('refuses a foreign Origin even with a valid token', async () => {
    const t = buildAuthApp();
    const b = await signInCustomer(t);
    const res = await b.agent
      .post('/auth/logout')
      .set('x-csrf-token', b.csrfToken)
      .set('origin', 'https://evil.example');
    expect(code(res)).toBe('CSRF_FAILED');
  });

  it('keeps the same token for the same browser', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    const again = await b.agent.get('/auth/csrf');
    expect((again.body as { csrfToken: string }).csrfToken).toBe(b.csrfToken);
    expect(again.headers['cache-control']).toBe('no-store');
  });
});

describe('session separation', () => {
  it('a customer session cannot reach admin routes, and an admin session cannot reach the account', async () => {
    const t = buildAuthApp();
    const customer = await signInCustomer(t);
    expect(code(await customer.get('/admin/auth/me'))).toBe('UNAUTHORIZED');

    const admin = await createStaff({ role: 'ADMIN' });
    const staff = await signInStaff(t.app, admin.email ?? '');
    expect(code(await staff.get('/account/sessions'))).toBe('UNAUTHORIZED');
    expect((await staff.get('/auth/session')).body).toEqual({ user: null });
  });
});
