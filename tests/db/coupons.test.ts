import { beforeEach, describe, expect, it } from 'vitest';

import type { Permission } from '../../src/domain/permissions.js';
import {
  browser,
  buildAuthApp,
  createStaff,
  signInStaff,
  type AuthTestApp,
  type Browser,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';
import { addToCart, checkoutBody, createJersey, LOCATIONS, seedShop } from '../helpers/shop.js';

interface AdminCoupon {
  id: string;
  code: string;
  state: string;
  usedCount: number;
  discountGiven: number;
}

interface Cart {
  subtotal: number;
  discountTotal: number;
  total: number | null;
  canCheckout: boolean;
  coupon: {
    code: string;
    discount: number;
    problem: string | null;
    shortBy: number | null;
  } | null;
}

// The test clock starts at 2026-11-29 09:00 UTC.
const STARTS = '2026-11-28T00:00:00.000Z';

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
});

async function staffWith(t: AuthTestApp, permissions: Permission[]) {
  const user = await createStaff({ permissions });
  return signInStaff(t.app, user.email ?? '');
}

const fields = (overrides: Record<string, unknown> = {}) => ({
  code: 'winter10',
  description: 'Winter promotion',
  type: 'PERCENT',
  percentOff: 10,
  minOrder: 0,
  startsAt: STARTS,
  ...overrides,
});

async function createCoupon(b: Browser, overrides: Record<string, unknown> = {}) {
  return (await b.post('/admin/coupons', fields(overrides)).expect(201)).body as AdminCoupon;
}

const cartIn = async (b: Browser) =>
  (await b.get(`/cart?districtId=${String(LOCATIONS.dhakaDistrict)}`).expect(200)).body as Cart;

const errorCode = (res: { body: unknown }) => (res.body as { error: { code: string } }).error.code;

describe('admin coupons', () => {
  it('needs the Manage offers and coupons permission', async () => {
    const t = buildAuthApp();
    const other = await staffWith(t, ['PRODUCTS_MANAGE']);
    await other.get('/admin/coupons').expect(403);
    await other.post('/admin/coupons', fields()).expect(403);
    const anonymous = await browser(t.app);
    await anonymous.get('/admin/coupons').expect(401);
  });

  it('stores codes in capitals, refuses duplicates and audits every change', async () => {
    const t = buildAuthApp();
    const b = await staffWith(t, ['OFFERS_MANAGE']);
    const coupon = await createCoupon(b);
    expect(coupon).toMatchObject({ code: 'WINTER10', state: 'ACTIVE', usedCount: 0 });
    expect(
      errorCode(await b.post('/admin/coupons', fields({ code: 'Winter10' })).expect(409)),
    ).toBe('COUPON_CODE_TAKEN');
    await b.put(`/admin/coupons/${coupon.id}`, fields({ percentOff: 15 })).expect(200);
    const off = (
      await b.post(`/admin/coupons/${coupon.id}/status`, { status: 'DISABLED' }).expect(200)
    ).body as AdminCoupon;
    expect(off.state).toBe('DISABLED');
    const audit = await prisma.auditLog.findMany({
      where: { entity: 'Coupon', entityId: coupon.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((a) => a.action)).toEqual([
      'coupon.create',
      'coupon.update',
      'coupon.status.change',
    ]);
  });

  it('checks the numbers for each type', async () => {
    const t = buildAuthApp();
    const b = await staffWith(t, ['OFFERS_MANAGE']);
    await b.post('/admin/coupons', fields({ percentOff: null })).expect(422);
    await b.post('/admin/coupons', fields({ percentOff: 95 })).expect(400);
    await b
      .post('/admin/coupons', fields({ type: 'FIXED', percentOff: null, amountOff: null }))
      .expect(422);
    await b.post('/admin/coupons', fields({ code: 'no spaces' })).expect(422);
    await b.post('/admin/coupons', fields({ endsAt: STARTS })).expect(422);
  });
});

describe('coupons in the cart and at checkout', () => {
  it('takes the code off after offers, keeps it on the order and counts the use', async () => {
    const t = buildAuthApp();
    const staff = await staffWith(t, ['OFFERS_MANAGE']);
    const coupon = await createCoupon(staff, {
      code: 'TAKA200',
      type: 'FIXED',
      percentOff: null,
      amountOff: 20_000,
      minOrder: 100_000,
    });
    const jersey = await createJersey({ price: 150_000 });
    const shopper = await browser(t.app);
    await addToCart(shopper, jersey.id, 1).expect(200);
    await shopper.put('/cart/coupon', { code: ' taka200 ' }).expect(200);

    const cart = await cartIn(shopper);
    expect(cart).toMatchObject({
      subtotal: 150_000,
      discountTotal: 20_000,
      total: 138_000,
      canCheckout: true,
      coupon: { code: 'TAKA200', discount: 20_000, problem: null },
    });

    const placed = (
      await shopper.post('/checkout', checkoutBody({ expectedTotal: 138_000 })).expect(201)
    ).body as { orderNumber: string };
    const order = await prisma.order.findUniqueOrThrow({
      where: { orderNumber: placed.orderNumber },
      include: { couponUsage: true },
    });
    expect(order).toMatchObject({
      discountTotal: 20_000,
      couponCode: 'TAKA200',
      couponDiscount: 20_000,
      total: 138_000,
    });
    expect(order.couponUsage).toMatchObject({ couponId: coupon.id, discount: 20_000 });
    // The cart is empty and the code is gone with it.
    expect((await cartIn(shopper)).coupon).toBeNull();

    const view = (await staff.get(`/admin/coupons/${coupon.id}`).expect(200)).body as AdminCoupon;
    expect(view).toMatchObject({ usedCount: 1, discountGiven: 20_000 });
  });

  it('gives the same answer for unknown and switched-off codes', async () => {
    const t = buildAuthApp();
    const staff = await staffWith(t, ['OFFERS_MANAGE']);
    const coupon = await createCoupon(staff);
    await staff.post(`/admin/coupons/${coupon.id}/status`, { status: 'DISABLED' }).expect(200);
    const jersey = await createJersey();
    const shopper = await browser(t.app);
    await addToCart(shopper, jersey.id, 1).expect(200);
    const off = await shopper.put('/cart/coupon', { code: 'WINTER10' }).expect(422);
    const unknown = await shopper.put('/cart/coupon', { code: 'NOPE123' }).expect(422);
    const errorOf = (r: { body: unknown }) => {
      const { code, message } = (r.body as { error: { code: string; message: string } }).error;
      return { code, message };
    };
    expect(errorOf(off)).toEqual(errorOf(unknown));
    expect(errorCode(off)).toBe('COUPON_NOT_VALID');
  });

  it('shows how much more is needed and blocks checkout below the minimum', async () => {
    const t = buildAuthApp();
    const staff = await staffWith(t, ['OFFERS_MANAGE']);
    await createCoupon(staff, { minOrder: 200_000 });
    const jersey = await createJersey({ price: 150_000 });
    const shopper = await browser(t.app);
    await addToCart(shopper, jersey.id, 1).expect(200);
    await shopper.put('/cart/coupon', { code: 'WINTER10' }).expect(200);
    const cart = await cartIn(shopper);
    expect(cart).toMatchObject({
      canCheckout: false,
      total: null,
      coupon: { problem: 'MIN_ORDER', shortBy: 50_000, discount: 0 },
    });
    const res = await shopper
      .post('/checkout', checkoutBody({ expectedTotal: 158_000 }))
      .expect(422);
    expect(errorCode(res)).toBe('COUPON_MIN_ORDER');

    await shopper.del('/cart/coupon').expect(200);
    await shopper.post('/checkout', checkoutBody({ expectedTotal: 158_000 })).expect(201);
  });

  it('allows one use per phone number, and a cancelled order frees it', async () => {
    const t = buildAuthApp();
    const staff = await staffWith(t, ['OFFERS_MANAGE', 'ORDERS_VIEW', 'ORDERS_UPDATE']);
    await createCoupon(staff);
    const jersey = await createJersey({ price: 100_000 });

    const first = await browser(t.app);
    await addToCart(first, jersey.id, 1).expect(200);
    await first.put('/cart/coupon', { code: 'WINTER10' }).expect(200);
    const placed = (
      await first.post('/checkout', checkoutBody({ expectedTotal: 98_000 })).expect(201)
    ).body as { orderNumber: string };

    // Same phone, another browser: refused at checkout.
    const second = await browser(t.app);
    await addToCart(second, jersey.id, 1).expect(200);
    await second.put('/cart/coupon', { code: 'WINTER10' }).expect(200);
    const res = await second.post('/checkout', checkoutBody({ expectedTotal: 98_000 })).expect(422);
    expect(errorCode(res)).toBe('COUPON_ALREADY_USED');

    // A different phone may use it.
    await second
      .post('/checkout', checkoutBody({ expectedTotal: 98_000, phone: '01812-345678' }))
      .expect(201);

    await prisma.order.update({
      where: { orderNumber: placed.orderNumber },
      data: { status: 'CANCELLED' },
    });
    const third = await browser(t.app);
    await addToCart(third, jersey.id, 1).expect(200);
    await third.put('/cart/coupon', { code: 'WINTER10' }).expect(200);
    await third.post('/checkout', checkoutBody({ expectedTotal: 98_000 })).expect(201);
  });

  it('stops at the total usage limit, even for orders placed at the same moment', async () => {
    const t = buildAuthApp();
    const staff = await staffWith(t, ['OFFERS_MANAGE']);
    await createCoupon(staff, { usageLimit: 1, perCustomerLimit: null });
    const jersey = await createJersey({ price: 100_000 });
    const shoppers = await Promise.all([browser(t.app), browser(t.app)]);
    for (const shopper of shoppers) {
      await addToCart(shopper, jersey.id, 1).expect(200);
      await shopper.put('/cart/coupon', { code: 'WINTER10' }).expect(200);
    }
    const results = await Promise.all(
      shoppers.map((shopper, i) =>
        shopper.post(
          '/checkout',
          checkoutBody({ expectedTotal: 98_000, phone: i === 0 ? '01712-345678' : '01812-345678' }),
        ),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(await prisma.couponUsage.count()).toBe(1);
  });

  it('expires at its end time', async () => {
    const t = buildAuthApp();
    const staff = await staffWith(t, ['OFFERS_MANAGE']);
    await createCoupon(staff, { endsAt: '2026-11-29T10:00:00.000Z' });
    const jersey = await createJersey();
    const shopper = await browser(t.app);
    await addToCart(shopper, jersey.id, 1).expect(200);
    await shopper.put('/cart/coupon', { code: 'WINTER10' }).expect(200);
    t.clock.advanceSeconds(2 * 60 * 60);
    const cart = await cartIn(shopper);
    expect(cart.coupon).toMatchObject({ problem: 'EXPIRED', discount: 0 });
    expect(cart.canCheckout).toBe(false);
  });
});
