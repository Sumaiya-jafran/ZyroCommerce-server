import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { SYSTEM_ACTOR } from '../../src/domain/actor.js';
import type { Permission } from '../../src/generated/prisma/enums.js';
import { safeErrorText } from '../../src/modules/jobs/queue.js';
import { AUTO_CANCEL_REASON, autoCancelUnconfirmed } from '../../src/modules/jobs/tasks.js';
import { JobWorker } from '../../src/modules/jobs/worker.js';
import type { Mailer } from '../../src/modules/mail/mailer.js';
import { OrderLinkCodec } from '../../src/modules/orders/identifiers.js';
import { changeOrderStatus } from '../../src/modules/orders/status-service.js';
import {
  browser,
  buildAuthApp,
  createStaff,
  signInStaff,
  TEST_SECRET,
  WEB_ORIGIN,
  type AuthTestApp,
  type Browser,
} from '../helpers/auth-app.js';
import { prisma, resetDatabase } from '../helpers/db.js';
import { captureLogger } from '../helpers/log-capture.js';
import { addToCart, checkoutBody, createJersey, LOCATIONS, seedShop } from '../helpers/shop.js';

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
});

interface OrderRow {
  id: string;
  orderNumber: string;
  customerPhone: string | null;
  awaitingPhoneCheck: boolean;
}
interface AdminOrder {
  id: string;
  status: string;
  paymentStatus: string;
  nextStatuses: string[];
  contactVisible: boolean;
  customer: { phone: string | null; name: string };
  address: { line: string | null; district: string };
  risk: { needsPhoneConfirm: boolean; phoneConfirmedAt: string | null };
  timeline: { kind: string; text: string; by: string }[];
  refundedAmount: number;
}

const errorCode = (body: unknown) => (body as { error: { code: string } }).error.code;

/** Places a storefront order as a guest and returns the order id. */
async function placeOrder(
  t: AuthTestApp,
  variantId: string,
  overrides: Record<string, unknown> = {},
  qty = 1,
) {
  const b = await browser(t.app);
  await addToCart(b, variantId, qty).expect(200);
  const res = await b.post('/checkout', checkoutBody(overrides)).expect(201);
  const { orderNumber } = res.body as { orderNumber: string };
  const order = await prisma.order.findUniqueOrThrow({ where: { orderNumber } });
  return order;
}

async function staffWith(t: AuthTestApp, permissions: Permission[]) {
  const user = await createStaff({ permissions });
  return { user, b: await signInStaff(t.app, user.email ?? '') };
}

async function ownerOf(t: AuthTestApp) {
  const user = await createStaff({ role: 'ADMIN' });
  return { user, b: await signInStaff(t.app, user.email ?? '') };
}

const setStatus = (b: Browser, id: string, to: string, extra: Record<string, unknown> = {}) =>
  b.post(`/admin/orders/${id}/status`, { to, ...extra });

describe('order list and details', () => {
  it('searches by order number, name and phone, and hides contact details without full access', async () => {
    const t = buildAuthApp();
    const variant = await createJersey();
    const order = await placeOrder(t, variant.id);
    await placeOrder(t, variant.id, { name: 'Karim Mia', phone: '01812-000111', email: undefined });

    const { b } = await staffWith(t, ['ORDERS_VIEW', 'CUSTOMERS_VIEW_FULL']);
    const all = (await b.get('/admin/orders').expect(200)).body as {
      items: OrderRow[];
      total: number;
    };
    expect(all.total).toBe(2);
    const byNumber = (await b.get(`/admin/orders?q=${order.orderNumber.toLowerCase()}`).expect(200))
      .body as { items: OrderRow[] };
    expect(byNumber.items.map((o) => o.orderNumber)).toEqual([order.orderNumber]);
    const byPhone = (await b.get('/admin/orders?q=01812000111').expect(200)).body as {
      items: OrderRow[];
    };
    expect(byPhone.items).toHaveLength(1);
    expect(byPhone.items[0]?.customerPhone).toBe('+8801812000111');
    const byName = (await b.get('/admin/orders?q=karim').expect(200)).body as { items: OrderRow[] };
    expect(byName.items).toHaveLength(1);

    // Inventory staff: orders yes, phone numbers and addresses no (A-11).
    const limited = await staffWith(t, ['ORDERS_VIEW', 'CUSTOMERS_VIEW_LIMITED']);
    const masked = (await limited.b.get('/admin/orders?q=01812000111').expect(200)).body as {
      items: OrderRow[];
    };
    expect(masked.items).toHaveLength(0);
    const detail = (await limited.b.get(`/admin/orders/${order.id}`).expect(200))
      .body as AdminOrder;
    expect(detail.contactVisible).toBe(false);
    expect(detail.customer.phone).toBeNull();
    expect(detail.address.line).toBeNull();
    expect(detail.address.district).toBe('Dhaka');
    expect(JSON.stringify(detail)).not.toContain('345678');

    const none = await staffWith(t, ['PRODUCTS_MANAGE']);
    await none.b.get('/admin/orders').expect(403);
  });
});

describe('status changes', () => {
  it('moves an order through delivery, records cash and refunds, and audits each step', async () => {
    const t = buildAuthApp();
    const variant = await createJersey({ stockQty: 5 });
    const order = await placeOrder(t, variant.id, { expectedTotal: 308_000 }, 2);
    const { b, user } = await ownerOf(t);

    const confirmed = (await setStatus(b, order.id, 'CONFIRMED', { note: 'Checked' }).expect(200))
      .body as AdminOrder;
    expect(confirmed.status).toBe('CONFIRMED');
    expect(confirmed.nextStatuses).toEqual(['PROCESSING', 'ON_HOLD', 'CANCELLED']);
    await setStatus(b, order.id, 'DELIVERED').expect(409);
    await setStatus(b, order.id, 'PROCESSING').expect(200);

    // Cash can only be recorded once the parcel is delivered (A-27).
    expect(
      errorCode((await b.post(`/admin/orders/${order.id}/cash-received`).expect(409)).body),
    ).toBe('PAYMENT_NOT_CONFIRMED');
    await setStatus(b, order.id, 'SHIPPED').expect(200);
    await setStatus(b, order.id, 'DELIVERED').expect(200);
    const paid = (await b.post(`/admin/orders/${order.id}/cash-received`).expect(200))
      .body as AdminOrder;
    expect(paid.paymentStatus).toBe('PAID');
    await b.post(`/admin/orders/${order.id}/cash-received`).expect(409);

    await b
      .post(`/admin/orders/${order.id}/refunds`, {
        amount: 999_999,
        reason: 'Too much',
        method: 'cash',
      })
      .expect(422);
    const partly = (
      await b
        .post(`/admin/orders/${order.id}/refunds`, {
          amount: 50_000,
          reason: 'Late delivery',
          method: 'bkash',
        })
        .expect(200)
    ).body as AdminOrder;
    expect(partly).toMatchObject({ paymentStatus: 'PARTIALLY_REFUNDED', refundedAmount: 50_000 });

    // A return inside the window puts both units into quarantine, not back on sale.
    const returned = (await setStatus(b, order.id, 'RETURNED').expect(200)).body as AdminOrder;
    expect(returned.status).toBe('RETURNED');
    const after = await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(after).toMatchObject({ stockQty: 3, quarantineQty: 2 });

    const audit = await prisma.auditLog.findMany({
      where: { entityId: order.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['order.status.change', 'order.cash.received', 'order.refund']),
    );
    expect(audit.every((a) => a.actorId === user.id)).toBe(true);
    expect(JSON.stringify(audit)).not.toContain('8801712345678');
  });

  it('needs a reason to cancel, releases stock, and refuses a return after the window', async () => {
    const t = buildAuthApp();
    const variant = await createJersey({ stockQty: 3 });
    const order = await placeOrder(t, variant.id);
    const { b } = await staffWith(t, ['ORDERS_VIEW', 'ORDERS_UPDATE']);

    expect(errorCode((await setStatus(b, order.id, 'CANCELLED').expect(422)).body)).toBe(
      'CANCEL_REASON_REQUIRED',
    );
    await setStatus(b, order.id, 'CANCELLED', { cancelReason: 'Customer changed mind' }).expect(
      200,
    );
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(3);

    const late = await placeOrder(t, variant.id, { phone: '01912-111222' });
    for (const to of ['CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED']) {
      await setStatus(b, late.id, to).expect(200);
    }
    await prisma.order.update({
      where: { id: late.id },
      data: { deliveredAt: new Date(t.clock.now().getTime() - 8 * 24 * 60 * 60 * 1000) },
    });
    expect(errorCode((await setStatus(b, late.id, 'RETURNED').expect(409)).body)).toBe(
      'RETURN_WINDOW_CLOSED',
    );
    // Refunds need their own permission (Q-21).
    await b
      .post(`/admin/orders/${late.id}/refunds`, { amount: 100, reason: 'Test', method: 'cash' })
      .expect(403);
  });

  it('changes many orders at once and reports the ones that could not move', async () => {
    const t = buildAuthApp();
    const variant = await createJersey({ stockQty: 10 });
    const one = await placeOrder(t, variant.id);
    const two = await placeOrder(t, variant.id, { phone: '01912-111222' });
    const { b } = await ownerOf(t);
    await setStatus(b, two.id, 'CANCELLED', { cancelReason: 'Duplicate' }).expect(200);

    const res = await b
      .post('/admin/orders/bulk-status', {
        orderIds: [one.id, two.id, randomUUID()],
        to: 'CONFIRMED',
      })
      .expect(200);
    const results = (res.body as { results: { ok: boolean; code: string | null }[] }).results;
    expect(results.map((r) => [r.ok, r.code])).toEqual([
      [true, null],
      [false, 'INVALID_ORDER_TRANSITION'],
      [false, 'NOT_FOUND'],
    ]);
  });
});

describe('phone confirmation queue', () => {
  it('lists risky orders, confirms by phone, and cancels when the customer did not order', async () => {
    const t = buildAuthApp();
    await prisma.setting.create({
      data: { key: 'risk.highValueThreshold', value: { v: 100_000 } },
    });
    const variant = await createJersey({ stockQty: 5 });
    const risky = await placeOrder(t, variant.id);
    const fake = await placeOrder(t, variant.id, { phone: '01912-111222', name: 'Someone Else' });
    expect(risky.needsPhoneConfirm).toBe(true);

    const { b } = await staffWith(t, ['ORDERS_VIEW', 'ORDERS_UPDATE', 'CUSTOMERS_VIEW_FULL']);
    const queue = (await b.get('/admin/orders?queue=phone-confirm').expect(200)).body as {
      items: OrderRow[];
    };
    expect(queue.items.map((o) => o.id)).toEqual([risky.id, fake.id]);
    expect(errorCode((await setStatus(b, risky.id, 'CONFIRMED').expect(409)).body)).toBe(
      'PHONE_CONFIRMATION_REQUIRED',
    );

    await b
      .post(`/admin/orders/${risky.id}/phone-check`, { result: 'NO_ANSWER', note: 'Rang twice' })
      .expect(200);
    const confirmed = (
      await b.post(`/admin/orders/${risky.id}/phone-check`, { result: 'CONFIRMED' }).expect(200)
    ).body as AdminOrder;
    expect(confirmed.status).toBe('CONFIRMED');
    expect(confirmed.risk.phoneConfirmedAt).not.toBeNull();
    expect(confirmed.timeline.filter((e) => e.kind === 'activity').map((e) => e.text)).toEqual([
      'Called, no answer',
      'Phone confirmed',
    ]);
    await b.post(`/admin/orders/${risky.id}/phone-check`, { result: 'CONFIRMED' }).expect(409);

    const rejected = (
      await b.post(`/admin/orders/${fake.id}/phone-check`, { result: 'REJECTED' }).expect(200)
    ).body as AdminOrder;
    expect(rejected.status).toBe('CANCELLED');
    expect((await b.get('/admin/orders?queue=phone-confirm').expect(200)).body).toMatchObject({
      total: 0,
    });

    // Calling customers needs their phone number, so full customer access is required.
    const limited = await staffWith(t, ['ORDERS_VIEW', 'ORDERS_UPDATE']);
    await limited.b
      .post(`/admin/orders/${fake.id}/phone-check`, { result: 'CONFIRMED' })
      .expect(403);
  });
});

describe('manual orders', () => {
  it('quotes, creates once per key, and refuses blocked phones', async () => {
    const t = buildAuthApp();
    const variant = await createJersey({ stockQty: 4 });
    const { b, user } = await staffWith(t, ['ORDERS_CREATE_MANUAL']);

    const found = (await b.get('/admin/orders/variant-search?q=test').expect(200)).body as {
      items: { variantId: string; stockQty: number }[];
    };
    expect(found.items.map((i) => i.variantId)).toContain(variant.id);

    const items = [{ variantId: variant.id, qty: 2 }];
    const quote = (
      await b
        .post('/admin/orders/manual/quote', { upazilaId: LOCATIONS.otherUpazila, items })
        .expect(200)
    ).body as { total: number; deliveryFee: number };
    expect(quote).toMatchObject({ deliveryFee: 13_000, total: 313_000 });

    const body = {
      idempotencyKey: randomUUID(),
      channel: 'MANUAL_PHONE',
      name: 'Walk In',
      phone: '01555-123456',
      upazilaId: LOCATIONS.otherUpazila,
      addressLine: 'Main Road, Laksam',
      items,
      expectedTotal: quote.total,
    };
    const first = (await b.post('/admin/orders/manual', body).expect(201)).body as {
      id: string;
      replayed: boolean;
    };
    const again = (await b.post('/admin/orders/manual', body).expect(201)).body as {
      id: string;
      replayed: boolean;
    };
    expect(again).toEqual({ ...first, replayed: true });
    const order = await prisma.order.findUniqueOrThrow({ where: { id: first.id } });
    expect(order).toMatchObject({
      channel: 'MANUAL_PHONE',
      createdById: user.id,
      needsPhoneConfirm: false,
      total: 313_000,
    });
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(2);

    await b
      .post('/admin/orders/manual', { ...body, idempotencyKey: randomUUID(), expectedTotal: 1 })
      .expect(409);

    await prisma.blockListEntry.create({
      data: { type: 'PHONE', value: '+8801555123456', reason: 'Fake orders', createdById: user.id },
    });
    expect(
      errorCode(
        (
          await b
            .post('/admin/orders/manual', { ...body, idempotencyKey: randomUUID() })
            .expect(422)
        ).body,
      ),
    ).toBe('CUSTOMER_BLOCKED');

    const viewer = await staffWith(t, ['ORDERS_VIEW']);
    await viewer.b
      .post('/admin/orders/manual', { ...body, idempotencyKey: randomUUID() })
      .expect(403);
  });
});

describe('customers', () => {
  it('lists customers with totals, keeps notes, and blocks them from checkout', async () => {
    const t = buildAuthApp();
    const variant = await createJersey({ stockQty: 10 });
    await placeOrder(t, variant.id);
    const customer = await prisma.customer.findUniqueOrThrow({
      where: { phone: '+8801712345678' },
    });
    const { b } = await staffWith(t, ['CUSTOMERS_VIEW_FULL', 'ORDERS_UPDATE']);

    const list = (await b.get('/admin/customers?q=01712345678').expect(200)).body as {
      items: { id: string; orderCount: number; totalSpent: number; phone: string }[];
    };
    expect(list.items).toEqual([
      expect.objectContaining({
        id: customer.id,
        orderCount: 1,
        totalSpent: 158_000,
        phone: '01712-345678',
      }),
    ]);

    await b
      .post(`/admin/customers/${customer.id}/notes`, { body: 'Prefers evening delivery' })
      .expect(201);
    const blocked = (
      await b
        .post(`/admin/customers/${customer.id}/block`, {
          reason: 'Refused three parcels',
          includeEmail: true,
        })
        .expect(200)
    ).body as { blocked: boolean; notes: { body: string }[] };
    expect(blocked.blocked).toBe(true);
    expect(blocked.notes.map((n) => n.body)).toEqual(['Prefers evening delivery']);

    const shopper = await browser(t.app);
    await addToCart(shopper, variant.id).expect(200);
    await shopper.post('/checkout', checkoutBody()).expect(422);
    // The email alone is blocked too.
    await shopper.post('/checkout', checkoutBody({ phone: '01912-999888' })).expect(422);

    await b.post(`/admin/customers/${customer.id}/unblock`).expect(200);
    await shopper.post('/checkout', checkoutBody()).expect(201);
    expect(
      await prisma.auditLog.count({
        where: { entityId: customer.id, action: { in: ['customer.block', 'customer.unblock'] } },
      }),
    ).toBe(2);

    // Limited access: names and order history only, no searching by phone, no notes or blocking.
    const limited = await staffWith(t, ['CUSTOMERS_VIEW_LIMITED']);
    const masked = (await limited.b.get('/admin/customers').expect(200)).body as {
      items: { phone: string | null; email: string | null }[];
    };
    expect(masked.items[0]).toMatchObject({ phone: null, email: null });
    expect((await limited.b.get('/admin/customers?q=01712345678').expect(200)).body).toMatchObject({
      total: 0,
    });
    await limited.b
      .post(`/admin/customers/${customer.id}/notes`, { body: 'Hello there' })
      .expect(403);
    await limited.b
      .post(`/admin/customers/${customer.id}/block`, { reason: 'No reason' })
      .expect(403);
  });
});

describe('job worker', () => {
  it('cancels unconfirmed COD orders after 48 hours and releases their stock', async () => {
    const t = buildAuthApp();
    const variant = await createJersey({ stockQty: 4 });
    const stale = await placeOrder(t, variant.id);
    const kept = await placeOrder(t, variant.id, { phone: '01912-111222' });
    await prisma.$transaction((tx) =>
      changeOrderStatus(tx, { orderId: kept.id, to: 'CONFIRMED', actor: SYSTEM_ACTOR }),
    );
    const { logger } = captureLogger();

    const placed = stale.placedAt.getTime();
    expect(await autoCancelUnconfirmed(prisma, new Date(placed + 47 * 3_600_000), logger)).toBe(0);
    expect(await autoCancelUnconfirmed(prisma, new Date(placed + 49 * 3_600_000), logger)).toBe(1);

    const cancelled = await prisma.order.findUniqueOrThrow({ where: { id: stale.id } });
    expect(cancelled).toMatchObject({ status: 'CANCELLED', cancelReason: AUTO_CANCEL_REASON });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: kept.id } })).status).toBe(
      'CONFIRMED',
    );
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(3);
    // System changes go on the order timeline, not the audit log (A-29).
    expect(await prisma.auditLog.count({ where: { entityId: stale.id } })).toBe(0);
    expect(await autoCancelUnconfirmed(prisma, new Date(placed + 50 * 3_600_000), logger)).toBe(0);
  });

  it('retries a failed email later and never stores the address in the error', async () => {
    const t = buildAuthApp();
    const variant = await createJersey();
    await placeOrder(t, variant.id);
    const capture = captureLogger();
    let fail = true;
    const sent: string[] = [];
    const flaky: Mailer = {
      send: (message) => {
        if (fail) return Promise.reject(new Error(`SMTP refused ${message.to}`));
        sent.push(message.to);
        return Promise.resolve();
      },
    };
    const worker = new JobWorker({
      prisma,
      mailer: flaky,
      logger: capture.logger,
      links: new OrderLinkCodec(TEST_SECRET),
      webOrigin: WEB_ORIGIN,
    });

    expect(await worker.runDue()).toBe(1);
    const job = await prisma.job.findFirstOrThrow();
    expect(job).toMatchObject({ attempts: 1, completedAt: null, lockedAt: null });
    expect(job.lastError).toBe('Error: SMTP refused [email]');
    expect(job.runAt.getTime()).toBeGreaterThan(Date.now());
    expect(capture.lines().join('\n')).not.toContain('rahim@example.test');

    expect(await worker.runDue()).toBe(0); // not due yet
    await prisma.job.update({ where: { id: job.id }, data: { runAt: new Date() } });
    fail = false;
    expect(await worker.runDue()).toBe(1);
    expect(sent).toEqual(['rahim@example.test']);
    expect((await prisma.job.findFirstOrThrow()).completedAt).not.toBeNull();
  });

  it('redacts emails and phone numbers from stored errors', () => {
    expect(safeErrorText(new Error('to a@b.co failed for +880 1712-345678'))).toBe(
      'Error: to [email] failed for [number]',
    );
  });
});
