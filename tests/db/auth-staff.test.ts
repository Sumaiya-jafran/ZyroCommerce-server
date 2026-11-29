import { Router } from 'express';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { defineRoute } from '../../src/http/route.js';
import type { ErrorBody } from '../../src/middleware/error-handler.js';
import { access } from '../../src/modules/auth/gate.js';
import { verifyPassword } from '../../src/modules/auth/password.js';
import {
  browser,
  buildAuthApp,
  createStaff,
  signInStaff,
  STAFF_PASSWORD,
  tokenFromLastEmail,
  WEB_ORIGIN,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';

const code = (res: { body: unknown }) => (res.body as ErrorBody).error.code;
const NEW_PASSWORD = 'a brand new long passphrase';

beforeEach(async () => {
  await resetDatabase();
});

describe('staff sign-in', () => {
  it('signs in with email and password and reports effective permissions', async () => {
    const t = buildAuthApp();
    const staff = await createStaff({ preset: 'ORDER_STAFF' });
    const b = await browser(t.app);
    const res = await b.post('/admin/auth/login', { email: staff.email, password: STAFF_PASSWORD });
    expect(res.status).toBe(200);
    expect(String(res.headers['set-cookie'])).toMatch(/zc_admin_rt=.*Path=\/admin\/auth/);

    const me = await b.get('/admin/auth/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ user: { id: staff.id, role: 'STAFF' } });
    // CUSTOMERS_VIEW_FULL implies CUSTOMERS_VIEW_LIMITED (A-30).
    expect((me.body as { permissions: string[] }).permissions).toEqual(
      [
        'COURIERS_MANAGE',
        'CUSTOMERS_VIEW_FULL',
        'CUSTOMERS_VIEW_LIMITED',
        'ORDERS_CREATE_MANUAL',
        'ORDERS_UPDATE',
        'ORDERS_VIEW',
        'REPORTS_LIMITED',
      ].sort(),
    );
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'staff.session.login' },
    });
    expect(audit.actorId).toBe(staff.id);
  });

  it('gives the same error for an unknown email and a wrong password', async () => {
    const t = buildAuthApp();
    const staff = await createStaff();
    const b = await browser(t.app);
    const wrong = await b.post('/admin/auth/login', {
      email: staff.email,
      password: 'not the password',
    });
    const unknown = await b.post('/admin/auth/login', {
      email: 'nobody@example.test',
      password: 'whatever',
    });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toMatchObject({
      error: { code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect' },
    });
    expect((unknown.body as ErrorBody).error.message).toBe((wrong.body as ErrorBody).error.message);
  });

  it('locks password sign-in after 5 failures, even for the right password, until the window ends', async () => {
    const t = buildAuthApp();
    const staff = await createStaff();
    const b = await browser(t.app);
    for (let i = 0; i < 5; i += 1) {
      await b
        .post('/admin/auth/login', { email: staff.email, password: 'wrong password' })
        .expect(401);
    }
    const locked = await b.post('/admin/auth/login', {
      email: staff.email,
      password: STAFF_PASSWORD,
    });
    expect(locked.status).toBe(429);
    t.clock.advanceSeconds(15 * 60 + 1);
    await b.post('/admin/auth/login', { email: staff.email, password: STAFF_PASSWORD }).expect(200);
  });

  it('refuses customers and deactivated staff', async () => {
    const t = buildAuthApp();
    const inactive = await createStaff({ isActive: false });
    const customer = await prisma.user.create({
      data: { name: 'C', email: 'c@example.test', role: 'CUSTOMER' },
    });
    const b = await browser(t.app);
    await b
      .post('/admin/auth/login', { email: inactive.email, password: STAFF_PASSWORD })
      .expect(401);
    await b
      .post('/admin/auth/login', { email: customer.email, password: STAFF_PASSWORD })
      .expect(401);
  });

  it('ends an admin session after 30 idle minutes', async () => {
    const t = buildAuthApp();
    const admin = await createStaff({ role: 'ADMIN' });
    const b = await signInStaff(t.app, admin.email ?? '');
    t.clock.advanceSeconds(31 * 60);
    expect(code(await b.get('/admin/auth/me'))).toBe('ACCESS_TOKEN_EXPIRED');
    expect(code(await b.post('/admin/auth/refresh'))).toBe('SESSION_INVALID');
  });

  it('ends an admin session after 12 hours even when active', async () => {
    const t = buildAuthApp();
    const admin = await createStaff({ role: 'ADMIN' });
    const b = await signInStaff(t.app, admin.email ?? '');
    for (let minutes = 0; minutes < 12 * 60 - 20; minutes += 20) {
      t.clock.advanceSeconds(20 * 60);
      await b.post('/admin/auth/refresh').expect(200);
    }
    t.clock.advanceSeconds(25 * 60);
    expect(code(await b.post('/admin/auth/refresh'))).toBe('SESSION_INVALID');
  });

  it('stops a deactivated account on its next request', async () => {
    const t = buildAuthApp();
    const staff = await createStaff({ preset: 'ORDER_STAFF' });
    const b = await signInStaff(t.app, staff.email ?? '');
    await b.get('/admin/auth/me').expect(200);
    await prisma.user.update({ where: { id: staff.id }, data: { isActive: false } });
    expect(code(await b.get('/admin/auth/me'))).toBe('SESSION_INVALID');
  });
});

describe('permission guard', () => {
  function appWithProtectedRoute() {
    return buildAuthApp({
      extraRoutes: (app, registry) => {
        const router = Router();
        defineRoute(
          router,
          registry,
          '/admin/test',
          {
            method: 'get',
            path: '/products',
            access: access.staff('PRODUCTS_MANAGE'),
            summary: 'test',
            tags: ['test'],
            response: z.object({ ok: z.boolean() }),
          },
          () => ({ ok: true }),
        );
        app.use('/admin/test', router);
      },
    });
  }

  it('allows the admin and staff holding the permission, refuses the rest', async () => {
    const t = appWithProtectedRoute();
    const admin = await createStaff({ role: 'ADMIN' });
    const inventory = await createStaff({ preset: 'INVENTORY_STAFF' });
    const orders = await createStaff({ preset: 'ORDER_STAFF' });

    expect(
      (await (await signInStaff(t.app, admin.email ?? '')).get('/admin/test/products')).status,
    ).toBe(200);
    expect(
      (await (await signInStaff(t.app, inventory.email ?? '')).get('/admin/test/products')).status,
    ).toBe(200);
    const denied = await (await signInStaff(t.app, orders.email ?? '')).get('/admin/test/products');
    expect(denied.status).toBe(403);
    expect(code(denied)).toBe('FORBIDDEN');
    expect(code(await (await browser(t.app)).get('/admin/test/products'))).toBe('UNAUTHORIZED');
  });

  it('applies a permission removed by the admin on the next request', async () => {
    const t = appWithProtectedRoute();
    const inventory = await createStaff({ preset: 'INVENTORY_STAFF' });
    const b = await signInStaff(t.app, inventory.email ?? '');
    await b.get('/admin/test/products').expect(200);
    await prisma.staffPermission.deleteMany({
      where: { userId: inventory.id, permission: 'PRODUCTS_MANAGE' },
    });
    expect((await b.get('/admin/test/products')).status).toBe(403);
  });

  it('refuses a forged access cookie', async () => {
    const t = appWithProtectedRoute();
    const b = await browser(t.app);
    const res = await b.agent
      .get('/admin/test/products')
      .set('Cookie', 'zc_admin_at=v1.eyJzaWQiOiJ4In0.forged');
    expect(code(res)).toBe('SESSION_INVALID');
  });
});

describe('password reset', () => {
  it('resets with a single-use link, signs out everywhere, and audits it', async () => {
    const t = buildAuthApp();
    const staff = await createStaff();
    const signedIn = await signInStaff(t.app, staff.email ?? '');

    const b = await browser(t.app);
    await b.post('/admin/auth/password/forgot', { email: staff.email }).expect(202);
    expect(t.mailer.last()?.text).toContain(`${WEB_ORIGIN}/admin/reset-password#token=`);
    const token = tokenFromLastEmail(t.mailer);

    await b.post('/admin/auth/password/reset', { token, password: NEW_PASSWORD }).expect(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: staff.id } });
    expect(await verifyPassword(user.passwordHash, NEW_PASSWORD)).toBe(true);
    expect(code(await signedIn.get('/admin/auth/me'))).toBe('SESSION_INVALID');
    expect(
      await prisma.auditLog.count({
        where: { action: 'staff.password.reset', entityId: staff.id },
      }),
    ).toBe(1);

    const reuse = await b.post('/admin/auth/password/reset', {
      token,
      password: 'another long passphrase',
    });
    expect(code(reuse)).toBe('RESET_LINK_INVALID');
    await b.post('/admin/auth/login', { email: staff.email, password: NEW_PASSWORD }).expect(200);
  });

  it('expires reset links after 30 minutes', async () => {
    const t = buildAuthApp();
    const staff = await createStaff();
    const b = await browser(t.app);
    await b.post('/admin/auth/password/forgot', { email: staff.email }).expect(202);
    t.clock.advanceSeconds(30 * 60 + 1);
    const res = await b.post('/admin/auth/password/reset', {
      token: tokenFromLastEmail(t.mailer),
      password: NEW_PASSWORD,
    });
    expect(code(res)).toBe('RESET_LINK_INVALID');
  });

  it('answers 202 for unknown and customer addresses without sending email', async () => {
    const t = buildAuthApp();
    await prisma.user.create({ data: { name: 'C', email: 'c@example.test', role: 'CUSTOMER' } });
    const b = await browser(t.app);
    await b.post('/admin/auth/password/forgot', { email: 'nobody@example.test' }).expect(202);
    await b.post('/admin/auth/password/forgot', { email: 'c@example.test' }).expect(202);
    expect(t.mailer.sent).toHaveLength(0);
  });

  it('rejects a short new password', async () => {
    const t = buildAuthApp();
    const b = await browser(t.app);
    const res = await b.post('/admin/auth/password/reset', {
      token: 'a'.repeat(43),
      password: 'short',
    });
    expect(code(res)).toBe('VALIDATION_FAILED');
  });
});

describe('password change', () => {
  it('needs the current password and signs out the other sessions only', async () => {
    const t = buildAuthApp();
    const staff = await createStaff();
    const here = await signInStaff(t.app, staff.email ?? '');
    const elsewhere = await signInStaff(t.app, staff.email ?? '');

    const wrong = await here.post('/admin/auth/password/change', {
      currentPassword: 'not it',
      newPassword: NEW_PASSWORD,
    });
    expect(code(wrong)).toBe('WRONG_PASSWORD');

    await here
      .post('/admin/auth/password/change', {
        currentPassword: STAFF_PASSWORD,
        newPassword: NEW_PASSWORD,
      })
      .expect(200);
    await here.get('/admin/auth/me').expect(200);
    expect(code(await elsewhere.get('/admin/auth/me'))).toBe('SESSION_INVALID');
    expect(await prisma.auditLog.count({ where: { action: 'staff.password.change' } })).toBe(1);
  });
});
