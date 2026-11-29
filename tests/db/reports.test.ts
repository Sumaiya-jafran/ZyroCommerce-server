import { beforeEach, describe, expect, it } from 'vitest';

import { resolveRange } from '../../src/modules/reports/service.js';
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

const errorCode = (body: unknown) => (body as { error: { code: string } }).error.code;

async function order(t: AuthTestApp, variantId: string, qty: number, placedAt: string) {
  const b = await browser(t.app);
  await addToCart(b, variantId, qty).expect(200);
  const res = await b
    .post('/checkout', checkoutBody({ expectedTotal: qty * 150_000 + 8_000 }))
    .expect(201);
  const { orderNumber } = res.body as { orderNumber: string };
  return prisma.order.update({ where: { orderNumber }, data: { placedAt: new Date(placedAt) } });
}

async function staffWith(t: AuthTestApp, permissions: Parameters<typeof createStaff>[0]) {
  const user = await createStaff(permissions);
  return signInStaff(t.app, user.email ?? '');
}

describe('reports', () => {
  it('counts Bangladesh days, leaves cancelled orders out of sales and hides money from limited reports', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey({ stockQty: 10, price: 150_000 });
    // 20:00 UTC on 1 Nov is 02:00 on 2 Nov in Dhaka.
    await order(t, jersey.id, 2, '2026-11-01T20:00:00Z');
    await order(t, jersey.id, 1, '2026-11-02T05:00:00Z');
    const cancelled = await order(t, jersey.id, 1, '2026-11-03T05:00:00Z');
    await prisma.order.update({ where: { id: cancelled.id }, data: { status: 'CANCELLED' } });
    await order(t, jersey.id, 1, '2026-10-20T05:00:00Z'); // outside the range

    const full = await staffWith(t, { role: 'ADMIN' });
    const sales = (await full.get('/admin/reports/sales?from=2026-11-01&to=2026-11-03').expect(200))
      .body as {
      days: { day: string; orders: number; units: number; sales: number; cancelled: number }[];
      totals: { orders: number; units: number; sales: number };
    };
    expect(sales.days.map((d) => [d.day, d.orders, d.units, d.cancelled])).toEqual([
      ['2026-11-01', 0, 0, 0],
      ['2026-11-02', 2, 3, 0],
      ['2026-11-03', 0, 0, 1],
    ]);
    // 3 jerseys at Tk 1,500 plus two Dhaka delivery fees of Tk 80.
    expect(sales.totals.sales).toBe(3 * 150_000 + 2 * 8_000);

    const kpis = (await full.get('/admin/reports/kpis?from=2026-11-01&to=2026-11-03').expect(200))
      .body as Record<string, number | null>;
    expect(kpis).toMatchObject({ ordersPlaced: 3, ordersCancelled: 1, sales: 466_000 });
    expect(kpis.averageOrderValue).toBe(233_000);

    const top = (
      await full.get('/admin/reports/top-products?from=2026-11-01&to=2026-11-03').expect(200)
    ).body as { items: { units: number; orders: number }[] };
    expect(top.items).toEqual([expect.objectContaining({ units: 3, orders: 2 })]);

    const limited = await staffWith(t, { preset: 'INVENTORY_STAFF' });
    const limitedKpis = (
      await limited.get('/admin/reports/kpis?from=2026-11-01&to=2026-11-03').expect(200)
    ).body as Record<string, number | null>;
    expect(limitedKpis.sales).toBeNull();
    expect(limitedKpis.ordersPlaced).toBe(3);
    await limited.get('/admin/reports/sales').expect(403);
    await limited.get('/admin/reports/orders.csv').expect(403);
    await limited.get('/admin/reports/stock').expect(200);
  });

  it('lists sold-out and low sizes with what sold, as JSON and CSV', async () => {
    const t = buildAuthApp();
    const low = await createJersey({ stockQty: 3 });
    await createJersey({ stockQty: 50 });
    await order(t, low.id, 3, t.clock.now().toISOString()); // stock reserved, not yet shipped
    await prisma.productVariant.update({ where: { id: low.id }, data: { stockQty: 0 } });

    const b = await staffWith(t, { preset: 'INVENTORY_STAFF' });
    const report = (await b.get('/admin/reports/stock').expect(200)).body as {
      items: { sku: string; stockQty: number; soldInRange: number }[];
    };
    expect(report.items).toHaveLength(1);
    expect(report.items[0]).toMatchObject({ stockQty: 0, soldInRange: 3 });
    const kpis = (await b.get('/admin/reports/kpis').expect(200)).body as Record<string, number>;
    expect(kpis.outOfStockSizes).toBe(1);

    const csv = await b.get('/admin/reports/stock.csv').expect(200);
    expect(csv.headers['content-type']).toMatch(/^text\/csv/);
    expect(csv.headers['content-disposition']).toMatch(/zyrocommerce-stock-\d{4}-\d{2}-\d{2}-to-/);
    expect(csv.text.startsWith('﻿Product,SKU')).toBe(true);
  });

  it('exports orders with contact details only for full customer access', async () => {
    const t = buildAuthApp();
    const jersey = await createJersey();
    await order(t, jersey.id, 1, t.clock.now().toISOString());
    const owner = await staffWith(t, { role: 'ADMIN' });
    const withContact = (await owner.get('/admin/reports/orders.csv').expect(200)).text;
    expect(withContact).toContain('01712-345678');
    const partial = await staffWith(t, { permissions: ['ORDERS_VIEW', 'REPORTS_FULL'] });
    const without = (await partial.get('/admin/reports/orders.csv').expect(200)).text;
    expect(without).toContain('Rahim Uddin');
    expect(without).not.toContain('345678');
    expect(without).not.toContain('House 12');
  });

  it('refuses bad or overlong ranges', async () => {
    const t = buildAuthApp();
    const b = await staffWith(t, { role: 'ADMIN' });
    expect(errorCode((await b.get('/admin/reports/kpis?from=2026-11-05&to=2026-11-01')).body)).toBe(
      'INVALID_RANGE',
    );
    expect(errorCode((await b.get('/admin/reports/kpis?from=2024-01-01&to=2026-11-01')).body)).toBe(
      'RANGE_TOO_LONG',
    );
    await b.get('/admin/reports/kpis?from=yesterday').expect(400);
    const range = resolveRange(new Date('2026-11-29T19:00:00Z'));
    expect(range.to).toBe('2026-11-30'); // already the 30th in Dhaka
    expect(range.from).toBe('2026-11-01');
  });
});

describe('audit log', () => {
  it('filters by area, record and person, and names staff', async () => {
    const t = buildAuthApp();
    const owner = await createStaff({ role: 'ADMIN' });
    const b = await signInStaff(t.app, owner.email ?? '');
    await b.patch('/admin/settings/general', { 'orders.returnWindowDays': 9 }).expect(200);
    const all = (await b.get('/admin/audit').expect(200)).body as {
      items: { action: string; actorName: string | null }[];
      total: number;
    };
    expect(all.items[0]).toMatchObject({
      action: 'settings.general.update',
      actorName: owner.name,
    });
    const settings = (await b.get('/admin/audit?action=settings').expect(200)).body as {
      total: number;
    };
    expect(settings.total).toBe(1);
    const mine = (await b.get(`/admin/audit?actorId=${owner.id}&action=staff.session`).expect(200))
      .body as { items: { action: string }[] };
    expect(mine.items.map((i) => i.action)).toEqual(['staff.session.login']);
    const none = (await b.get('/admin/audit?from=2020-01-01&to=2020-01-02').expect(200)).body as {
      total: number;
    };
    expect(none.total).toBe(0);
    await b.get('/admin/audit?action=DROP%20TABLE').expect(400);
  });
});
