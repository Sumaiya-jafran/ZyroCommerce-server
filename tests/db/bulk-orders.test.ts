import { beforeEach, describe, expect, it } from 'vitest';

import {
  browser,
  buildAuthApp,
  createStaff,
  signInStaff,
  type AuthTestApp,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';
import { addToCart, checkoutBody, createJersey, seedShop } from '../helpers/shop.js';

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
});

async function placeOrder(t: AuthTestApp, overrides: Record<string, unknown> = {}) {
  const variant = await createJersey({ stockQty: 5 });
  const b = await browser(t.app);
  await addToCart(b, variant.id, 1).expect(200);
  const res = await b.post('/checkout', checkoutBody(overrides));
  if (res.status !== 201)
    throw new Error(`checkout ${String(res.status)} ${JSON.stringify(res.body)}`);
  return prisma.order.findUniqueOrThrow({
    where: { orderNumber: (res.body as { orderNumber: string }).orderNumber },
  });
}

async function staffWith(t: AuthTestApp, permissions: Parameters<typeof createStaff>[0]) {
  const user = await createStaff(permissions);
  return signInStaff(t.app, user.email ?? '');
}

const csvOf = (text: string) => text.replace(/^\uFEFF/, '').trim().split('\r\n');

describe('orders CSV of selected orders', () => {
  it('lists the chosen orders in order, with contact details only for full access', async () => {
    const t = buildAuthApp();
    const a = await placeOrder(t, { name: '=HYPERLINK("x")' });
    const b = await placeOrder(t);
    const full = await staffWith(t, { permissions: ['ORDERS_VIEW', 'CUSTOMERS_VIEW_FULL'] });
    const res = await full.post('/admin/orders/export', { orderIds: [b.id, a.id] }).expect(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/zyrocommerce-orders-/);
    const text = res.text;
    expect(text.startsWith('\uFEFF')).toBe(true);
    const lines = csvOf(text);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^Order,Placed \(Dhaka time\),Status/);
    expect(lines[1]).toContain(b.orderNumber);
    expect(lines[1]).toContain('01712-345678');
    expect(lines[1]).toContain('(M, Blue) x1');
    // A name that looks like a formula is neutralised.
    expect(lines[2]).toContain(`"'=HYPERLINK(""x"")"`);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'orders.export' } });
    expect(audit.after).toEqual({ count: 2, fullContact: true });

    const limited = await staffWith(t, { permissions: ['ORDERS_VIEW', 'CUSTOMERS_VIEW_LIMITED'] });
    const hidden = await limited.post('/admin/orders/export', { orderIds: [b.id] }).expect(200);
    expect(hidden.text).not.toContain('01712');
    expect(hidden.text).not.toContain('House 12');
  });

  it('needs View orders and caps the selection', async () => {
    const t = buildAuthApp();
    const order = await placeOrder(t);
    const none = await staffWith(t, { permissions: ['PRODUCTS_MANAGE'] });
    await none.post('/admin/orders/export', { orderIds: [order.id] }).expect(403);
    const viewer = await staffWith(t, { permissions: ['ORDERS_VIEW'] });
    const many = Array.from({ length: 101 }, () => order.id);
    await viewer.post('/admin/orders/export', { orderIds: many }).expect(400);
    await viewer.post('/admin/orders/export', { orderIds: [] }).expect(400);
  });
});

describe('bulk courier booking', () => {
  it('books each confirmed order and reports the ones it could not', async () => {
    const t = buildAuthApp();
    const s = await staffWith(t, {
      permissions: ['ORDERS_VIEW', 'ORDERS_UPDATE', 'COURIERS_MANAGE', 'CUSTOMERS_VIEW_FULL'],
    });
    const one = await placeOrder(t);
    const two = await placeOrder(t);
    const pending = await placeOrder(t);
    for (const o of [one, two]) {
      await s.post(`/admin/orders/${o.id}/status`, { to: 'CONFIRMED' }).expect(200);
    }
    const res = await s
      .post('/admin/orders/bulk-shipments', {
        orderIds: [one.id, pending.id, two.id],
        courier: 'MOCK',
      })
      .expect(200);
    expect(res.body).toEqual({
      results: [
        expect.objectContaining({ orderId: one.id, outcome: 'BOOKED' }),
        expect.objectContaining({
          orderId: pending.id,
          orderNumber: pending.orderNumber,
          outcome: 'ERROR',
          code: 'ORDER_NOT_SHIPPABLE',
        }),
        expect.objectContaining({ orderId: two.id, outcome: 'BOOKED' }),
      ],
    });
    expect(await prisma.shipment.count({ where: { bookingStatus: 'BOOKED' } })).toBe(2);

    // Booking again reports the existing booking instead of making a second one.
    const again = await s
      .post('/admin/orders/bulk-shipments', { orderIds: [one.id], courier: 'MOCK' })
      .expect(200);
    expect(again.body).toMatchObject({ results: [{ outcome: 'ERROR', code: 'SHIPMENT_EXISTS' }] });
  });

  it('refuses real couriers in sandbox mode and needs both shipping permissions', async () => {
    const t = buildAuthApp();
    const order = await placeOrder(t);
    const s = await staffWith(t, {
      permissions: ['ORDERS_VIEW', 'ORDERS_UPDATE', 'COURIERS_MANAGE'],
    });
    const res = await s.post('/admin/orders/bulk-shipments', {
      orderIds: [order.id],
      courier: 'STEADFAST',
    });
    expect([409, 422]).toContain(res.status);
    const orders = await staffWith(t, { permissions: ['ORDERS_VIEW', 'ORDERS_UPDATE'] });
    await orders
      .post('/admin/orders/bulk-shipments', { orderIds: [order.id], courier: 'MOCK' })
      .expect(403);
  });
});
