import { beforeEach, describe, expect, it } from 'vitest';

import { stepAt, totpCode } from '../../src/modules/auth/totp.js';
import {
  browser,
  buildAuthApp,
  createStaff,
  STAFF_PASSWORD,
  type AuthTestApp,
  type Browser,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';

beforeEach(async () => {
  await resetDatabase();
});

const errorCode = (body: unknown) => (body as { error: { code: string } }).error.code;

type LoginBody =
  | { status: 'ok'; twoFactorSetupRequired: boolean }
  | { status: 'two_factor_required'; challenge: string };

async function passwordStep(t: AuthTestApp, email: string) {
  const b = await browser(t.app);
  const res = await b.post('/admin/auth/login', { email, password: STAFF_PASSWORD }).expect(200);
  return { b, body: res.body as LoginBody };
}

/** Signs in, sets up two-step sign-in with the app code and returns the secret and codes. */
async function turnOn(t: AuthTestApp, b: Browser) {
  const setup = await b.post('/admin/auth/two-factor/setup').expect(200);
  const { secret, otpauthUrl } = setup.body as { secret: string; otpauthUrl: string };
  expect(otpauthUrl).toContain(`secret=${secret}`);
  const res = await b
    .post('/admin/auth/two-factor/enable', { code: totpCode(secret, stepAt(t.clock.now())) })
    .expect(200);
  return { secret, recoveryCodes: (res.body as { recoveryCodes: string[] }).recoveryCodes };
}

describe('admin must set up two-step sign-in', () => {
  it('blocks the admin until it is on, then lets them in', async () => {
    const t = buildAuthApp({ adminTwoFactor: true });
    const admin = await createStaff({ role: 'ADMIN' });
    const { b, body } = await passwordStep(t, admin.email ?? '');
    expect(body).toEqual({ status: 'ok', twoFactorSetupRequired: true });
    expect(errorCode((await b.get('/admin/orders').expect(403)).body)).toBe(
      'TWO_FACTOR_SETUP_REQUIRED',
    );
    const me = await b.get('/admin/auth/me').expect(200);
    expect(me.body).toMatchObject({ twoFactor: { enabled: false, setupRequired: true } });

    // A wrong first code changes nothing.
    await b.post('/admin/auth/two-factor/setup').expect(200);
    expect(
      errorCode((await b.post('/admin/auth/two-factor/enable', { code: '000000' })).body),
    ).toBe('TWO_FACTOR_CODE_INVALID');

    const { secret, recoveryCodes } = await turnOn(t, b);
    expect(recoveryCodes).toHaveLength(10);
    expect(new Set(recoveryCodes).size).toBe(10);
    for (const code of recoveryCodes) expect(code).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/);
    await b.get('/admin/orders').expect(200);

    // Stored encrypted and hashed only.
    const row = await prisma.user.findUniqueOrThrow({ where: { id: admin.id } });
    expect(row.totpSecretEnc).not.toContain(secret);
    const hashes = await prisma.twoFactorRecoveryCode.findMany({ where: { userId: admin.id } });
    expect(hashes.map((h) => h.codeHash)).not.toContain(recoveryCodes[0]);
    expect(await prisma.auditLog.count({ where: { action: 'staff.two_factor.enable' } })).toBe(1);

    const status = await b.get('/admin/auth/two-factor').expect(200);
    expect(status.body).toMatchObject({ enabled: true, required: true, recoveryCodesLeft: 10 });
    // The admin cannot switch it off while it is required.
    const off = await b.post('/admin/auth/two-factor/disable', {
      code: totpCode(secret, stepAt(t.clock.now()) + 1),
    });
    expect(errorCode(off.body)).toBe('TWO_FACTOR_REQUIRED');
  });

  it('refuses a set-up confirmed too late', async () => {
    const t = buildAuthApp({ adminTwoFactor: true });
    const admin = await createStaff({ role: 'ADMIN' });
    const { b } = await passwordStep(t, admin.email ?? '');
    const setup = await b.post('/admin/auth/two-factor/setup').expect(200);
    t.clock.advanceSeconds(16 * 60);
    const { secret } = setup.body as { secret: string };
    const res = await b.post('/admin/auth/two-factor/enable', {
      code: totpCode(secret, stepAt(t.clock.now())),
    });
    // Access tokens last 5 minutes; refresh first, as the admin app does.
    if (res.status === 401) {
      await b.post('/admin/auth/refresh').expect(200);
      const again = await b.post('/admin/auth/two-factor/enable', {
        code: totpCode(secret, stepAt(t.clock.now())),
      });
      expect(errorCode(again.body)).toBe('TWO_FACTOR_SETUP_EXPIRED');
    } else {
      expect(errorCode(res.body)).toBe('TWO_FACTOR_SETUP_EXPIRED');
    }
  });
});

describe('signing in with two-step sign-in on', () => {
  async function staffWithTwoFactor(t: AuthTestApp) {
    const staff = await createStaff({ permissions: ['ORDERS_VIEW'] });
    const { b } = await passwordStep(t, staff.email ?? '');
    const on = await turnOn(t, b);
    return { staff, ...on };
  }

  it('asks for the code after the password and starts the session only then', async () => {
    const t = buildAuthApp();
    const { staff, secret, recoveryCodes } = await staffWithTwoFactor(t);
    t.clock.advanceSeconds(60);

    const { b, body } = await passwordStep(t, staff.email ?? '');
    expect(body.status).toBe('two_factor_required');
    const challenge = body.status === 'two_factor_required' ? body.challenge : '';
    await b.get('/admin/auth/me').expect(401);

    const wrong = await b.post('/admin/auth/login/two-factor', { challenge, code: '123456' });
    expect(errorCode(wrong.body)).toBe('TWO_FACTOR_CODE_INVALID');
    const code = totpCode(secret, stepAt(t.clock.now()));
    await b.post('/admin/auth/login/two-factor', { challenge, code }).expect(200);
    await b.get('/admin/orders').expect(200);
    // The challenge is single use.
    const reuse = await b.post('/admin/auth/login/two-factor', { challenge, code });
    expect(errorCode(reuse.body)).toBe('TWO_FACTOR_CHALLENGE_INVALID');

    // The same app code cannot be used again, even on a new challenge.
    const second = await passwordStep(t, staff.email ?? '');
    const c2 = second.body.status === 'two_factor_required' ? second.body.challenge : '';
    const replay = await second.b.post('/admin/auth/login/two-factor', { challenge: c2, code });
    expect(errorCode(replay.body)).toBe('TWO_FACTOR_CODE_INVALID');

    // A backup code works once, typed in any case.
    const backup = (recoveryCodes[0] ?? '').toUpperCase();
    await second.b
      .post('/admin/auth/login/two-factor', { challenge: c2, code: backup })
      .expect(200);
    const third = await passwordStep(t, staff.email ?? '');
    const c3 = third.body.status === 'two_factor_required' ? third.body.challenge : '';
    const used = await third.b.post('/admin/auth/login/two-factor', {
      challenge: c3,
      code: backup,
    });
    expect(errorCode(used.body)).toBe('TWO_FACTOR_CODE_INVALID');

    const logins = await prisma.auditLog.findMany({
      where: { action: 'staff.session.login', entityId: staff.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(logins.map((l) => l.after)).toEqual([
      null,
      { twoFactor: 'app' },
      { twoFactor: 'recovery' },
    ]);
  });

  it('ends the challenge after five wrong codes', async () => {
    const t = buildAuthApp();
    const { staff, secret } = await staffWithTwoFactor(t);
    t.clock.advanceSeconds(60);
    const { b, body } = await passwordStep(t, staff.email ?? '');
    const challenge = body.status === 'two_factor_required' ? body.challenge : '';
    for (let i = 0; i < 5; i++) {
      await b.post('/admin/auth/login/two-factor', { challenge, code: '000000' }).expect(400);
    }
    const res = await b.post('/admin/auth/login/two-factor', {
      challenge,
      code: totpCode(secret, stepAt(t.clock.now())),
    });
    expect(errorCode(res.body)).toBe('TWO_FACTOR_CHALLENGE_INVALID');
  });

  it('lets staff switch it off and get new backup codes', async () => {
    const t = buildAuthApp();
    const staff = await createStaff({ permissions: ['ORDERS_VIEW'] });
    const { b } = await passwordStep(t, staff.email ?? '');
    const { secret, recoveryCodes } = await turnOn(t, b);
    t.clock.advanceSeconds(30);
    const fresh = await b
      .post('/admin/auth/two-factor/recovery-codes', {
        code: totpCode(secret, stepAt(t.clock.now())),
      })
      .expect(200);
    expect((fresh.body as { recoveryCodes: string[] }).recoveryCodes).not.toContain(
      recoveryCodes[0],
    );
    await b
      .post('/admin/auth/two-factor/disable', {
        code: (fresh.body as { recoveryCodes: string[] }).recoveryCodes[0],
      })
      .expect(200);
    const { body } = await passwordStep(t, staff.email ?? '');
    expect(body).toEqual({ status: 'ok', twoFactorSetupRequired: false });
  });
});

describe('resetting someone else’s two-step sign-in', () => {
  it('clears it and signs them out; never your own; only an admin resets an admin', async () => {
    const t = buildAuthApp();
    const staff = await createStaff({ permissions: ['ORDERS_VIEW'] });
    const { b: staffBrowser } = await passwordStep(t, staff.email ?? '');
    await turnOn(t, staffBrowser);

    const admin = await createStaff({ role: 'ADMIN' });
    const { b: adminBrowser } = await passwordStep(t, admin.email ?? '');
    const list = await adminBrowser.get(`/admin/staff/${staff.id}`).expect(200);
    expect(list.body).toMatchObject({ twoFactorEnabled: true });

    const res = await adminBrowser.post(`/admin/staff/${staff.id}/two-factor/reset`).expect(200);
    expect(res.body).toMatchObject({ twoFactorEnabled: false });
    await staffBrowser.get('/admin/orders').expect(401);
    expect(await prisma.twoFactorRecoveryCode.count({ where: { userId: staff.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'staff.two_factor.reset' } })).toBe(1);

    const self = await adminBrowser.post(`/admin/staff/${admin.id}/two-factor/reset`);
    expect(errorCode(self.body)).toBe('CANNOT_CHANGE_SELF');

    // A staff manager who is not the admin cannot touch the admin account.
    const manager = await createStaff({ permissions: ['STAFF_MANAGE'] });
    const { b: managerBrowser } = await passwordStep(t, manager.email ?? '');
    await managerBrowser.post(`/admin/staff/${admin.id}/two-factor/reset`).expect(404);
  });
});
