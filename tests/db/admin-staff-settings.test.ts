import { beforeEach, describe, expect, it } from 'vitest';

import {
  browser,
  buildAuthApp,
  createStaff,
  signInStaff,
  tokenFromLastEmail,
  type AuthTestApp,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';
import { addToCart, checkoutBody, createJersey, seedShop } from '../helpers/shop.js';

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
});

const errorCode = (body: unknown) => (body as { error: { code: string } }).error.code;

interface Staff {
  id: string;
  role: string;
  preset: string | null;
  isActive: boolean;
  passwordSet: boolean;
  permissions: string[];
}

async function admin(t: AuthTestApp) {
  const user = await createStaff({ role: 'ADMIN' });
  return { user, b: await signInStaff(t.app, user.email ?? '') };
}

describe('staff accounts', () => {
  it('creates staff from a preset, emails an invitation and lets them choose a password', async () => {
    const t = buildAuthApp();
    const { b } = await admin(t);
    const created = (
      await b
        .post('/admin/staff', { name: 'Nadia', email: 'Nadia@Example.test', preset: 'ORDER_STAFF' })
        .expect(201)
    ).body as Staff;
    expect(created.role).toBe('STAFF');
    expect(created.passwordSet).toBe(false);
    expect(created.permissions).toContain('ORDERS_UPDATE');
    expect(created.permissions).not.toContain('STAFF_MANAGE');
    expect(t.mailer.last()?.to).toBe('nadia@example.test');
    expect(t.mailer.last()?.text).toContain('72 hours');

    const again = await b.post('/admin/staff', {
      name: 'Nadia 2',
      email: 'nadia@example.test',
      preset: 'ORDER_STAFF',
    });
    expect(errorCode(again.body)).toBe('EMAIL_TAKEN');

    const token = tokenFromLastEmail(t.mailer);
    const guest = await browser(t.app);
    await guest
      .post('/admin/auth/password/reset', { token, password: 'a brand new long password' })
      .expect(200);
    const staff = await signInStaff(t.app, 'nadia@example.test', 'a brand new long password');
    await staff.get('/admin/orders').expect(200);
    await staff.get('/admin/staff').expect(403);

    const audit = await prisma.auditLog.findMany({ where: { entityId: created.id } });
    expect(audit.map((a) => a.action).sort()).toEqual(
      expect.arrayContaining(['staff.account.create', 'staff.permission.change']),
    );
  });

  it('changes permissions at once and records what was granted and revoked', async () => {
    const t = buildAuthApp();
    const { b } = await admin(t);
    const user = await createStaff({ preset: 'INVENTORY_STAFF' });
    const sb = await signInStaff(t.app, user.email ?? '');
    await sb.get('/admin/reports/sales').expect(403);

    const updated = (
      await b
        .patch(`/admin/staff/${user.id}`, {
          permissions: ['PRODUCTS_MANAGE', 'REPORTS_FULL'],
        })
        .expect(200)
    ).body as Staff;
    expect(updated.permissions).toEqual(['PRODUCTS_MANAGE', 'REPORTS_FULL']);
    await sb.get('/admin/reports/sales').expect(200);
    await sb.get('/admin/inventory/attention').expect(403);

    const entry = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: user.id, action: 'staff.permission.change' },
      orderBy: { createdAt: 'desc' },
    });
    expect(entry.after).toMatchObject({
      granted: ['REPORTS_FULL'],
      revoked: ['CUSTOMERS_VIEW_LIMITED', 'ORDERS_VIEW', 'REPORTS_LIMITED', 'STOCK_MANAGE'],
    });

    const activity = (await b.get(`/admin/staff/${user.id}/activity`).expect(200)).body as {
      items: { action: string }[];
    };
    expect(activity.items.map((i) => i.action)).toContain('staff.session.login');
  });

  it('switches an account off and signs it out, but never yourself or the last admin', async () => {
    const t = buildAuthApp();
    const { user: owner, b } = await admin(t);
    const user = await createStaff({ preset: 'ORDER_STAFF' });
    const sb = await signInStaff(t.app, user.email ?? '');

    const off = (await b.post(`/admin/staff/${user.id}/active`, { active: false }).expect(200))
      .body as Staff;
    expect(off.isActive).toBe(false);
    await sb.get('/admin/orders').expect(401);
    await b.post(`/admin/staff/${user.id}/active`, { active: true }).expect(200);

    expect(
      errorCode((await b.post(`/admin/staff/${owner.id}/active`, { active: false })).body),
    ).toBe('CANNOT_CHANGE_SELF');
    expect(errorCode((await b.patch(`/admin/staff/${owner.id}`, { permissions: [] })).body)).toBe(
      'ADMIN_HAS_ALL_PERMISSIONS',
    );

    // A second admin may switch the first off, but not the last one standing.
    const second = await createStaff({ role: 'ADMIN' });
    const b2 = await signInStaff(t.app, second.email ?? '');
    await b2.post(`/admin/staff/${owner.id}/active`, { active: false }).expect(200);
    await prisma.user.update({ where: { id: owner.id }, data: { isActive: true } });
    await prisma.user.update({ where: { id: second.id }, data: { role: 'STAFF' } });
    await prisma.staffPermission.create({
      data: { userId: second.id, permission: 'STAFF_MANAGE', grantedById: owner.id },
    });
    expect(
      errorCode((await b2.post(`/admin/staff/${owner.id}/active`, { active: false })).body),
    ).toBe('LAST_ADMIN');
  });

  it('resends an invitation and the old link stops working', async () => {
    const t = buildAuthApp();
    const { b } = await admin(t);
    const created = (
      await b
        .post('/admin/staff', {
          name: 'Rafi',
          email: 'rafi@example.test',
          preset: 'INVENTORY_STAFF',
        })
        .expect(201)
    ).body as Staff;
    const first = tokenFromLastEmail(t.mailer);
    await b.post(`/admin/staff/${created.id}/invite`).expect(200);
    const second = tokenFromLastEmail(t.mailer);
    expect(second).not.toBe(first);
    const guest = await browser(t.app);
    await guest
      .post('/admin/auth/password/reset', { token: first, password: 'a brand new long password' })
      .expect(400);
    await guest
      .post('/admin/auth/password/reset', { token: second, password: 'a brand new long password' })
      .expect(200);
  });

  it('needs the Manage staff permission', async () => {
    const t = buildAuthApp();
    const user = await createStaff({ preset: 'ORDER_STAFF' });
    const sb = await signInStaff(t.app, user.email ?? '');
    await sb.get('/admin/staff').expect(403);
    await sb
      .post('/admin/staff', { name: 'X', email: 'x@example.test', preset: 'ORDER_STAFF' })
      .expect(403);
    await sb.get('/admin/audit').expect(403);
  });
});

describe('general settings', () => {
  it('saves changed settings with one audit entry that hides contact details', async () => {
    const t = buildAuthApp();
    const { b } = await admin(t);
    const before = (await b.get('/admin/settings/general').expect(200)).body as Record<
      string,
      unknown
    >;
    expect(before['payments.codEnabled']).toBe(true);
    expect(before['courier.mode']).toBe('sandbox');

    const after = (
      await b
        .patch('/admin/settings/general', {
          'shop.name': 'Zyro Jerseys',
          'shop.contactEmail': 'hello@zyro.test',
          'orders.returnWindowDays': 10,
          'courier.mode': 'live',
        })
        .expect(200)
    ).body as Record<string, unknown>;
    expect(after['shop.name']).toBe('Zyro Jerseys');
    expect(after['orders.returnWindowDays']).toBe(10);

    const audit = await prisma.auditLog.findMany({ where: { action: 'settings.general.update' } });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0]?.after)).not.toContain('hello@zyro.test');
    expect(audit[0]?.after).toMatchObject({
      'orders.returnWindowDays': 10,
      'courier.mode': 'live',
    });

    await b.patch('/admin/settings/general', { 'orders.returnWindowDays': -1 }).expect(400);
    await b.patch('/admin/settings/general', { 'unknown.key': 1 }).expect(400);

    const info = (await (await browser(t.app)).get('/shop/info').expect(200)).body as {
      shopName: string;
      checkoutOpen: boolean;
    };
    expect(info).toMatchObject({ shopName: 'Zyro Jerseys', checkoutOpen: true });
  });

  it('pauses storefront checkout when Cash on Delivery is switched off', async () => {
    const t = buildAuthApp();
    const { b } = await admin(t);
    await b.patch('/admin/settings/general', { 'payments.codEnabled': false }).expect(200);
    const variant = await createJersey();
    const shopper = await browser(t.app);
    await addToCart(shopper, variant.id).expect(200);
    const res = await shopper.post('/checkout', checkoutBody());
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe('CHECKOUT_PAUSED');
    expect(await prisma.order.count()).toBe(0);
  });

  it('follows the notification settings', async () => {
    const t = buildAuthApp();
    const { b } = await admin(t);
    await b
      .patch('/admin/settings/general', {
        'notifications.customerOrderEmail': false,
        'notifications.newOrderEmail': 'orders@zyro.test',
      })
      .expect(200);
    const variant = await createJersey();
    const shopper = await browser(t.app);
    await addToCart(shopper, variant.id).expect(200);
    await shopper.post('/checkout', checkoutBody()).expect(201);
    const sentBefore = t.mailer.sent.length;
    await t.worker.runDue();
    const sent = t.mailer.sent.slice(sentBefore);
    expect(sent.map((m) => m.to)).toEqual(['orders@zyro.test']);
    expect(sent[0]?.subject).toMatch(/^New order ZC-/);
    expect(sent[0]?.text).not.toContain('Rahim');
    expect(sent[0]?.text).not.toContain('345678');
  });
});
